// Every error the server answers leaves as the flat envelope: 404, 405, a malformed JSON body,
// an HTTPException, and anything a handler throws.
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Failure, type FailureClass } from "../failure/failure.ts";
import { errorResponse } from "../work/http.ts";

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

const nextSteps: Record<string, string> = {
	usage: "check the request's method, path and body against the API",
	auth: "send the request with valid credentials",
	permission: "send it as a caller that may do this",
	not_found: "check the path against the API's routes",
	conflict: "read the current state, then retry",
	timeout: "retry; if it repeats, check what the server waits on",
	remote: "retry later",
	internal: "retry once; if it repeats, report it with the request",
};

/** The methods with a route for path, HEAD also when GET has one; empty when no method has one. */
export function allowedMethods(root: Hono, path: string): string[] {
	const allowed: string[] = [];
	for (const method of METHODS) {
		const routed = root.router.match(method, path)[0].some(([[, route]]) => route.method === method);
		if (routed || (method === "HEAD" && allowed.includes("GET"))) allowed.push(method);
	}
	return allowed;
}

/** Root's notFound: 405 with Allow when another method has a route for the path, else 404. */
export function notFound(root: Hono): (c: Context) => Response {
	return (c) => {
		const { method, path } = c.req;
		const allowed = allowedMethods(root, path);
		if (allowed.length === 0) {
			return errorResponse(new Failure("not_found", `no route for ${method} ${path}`, nextSteps.not_found ?? "", { details: { method, path } }));
		}
		const res = errorResponse(
			new Failure("usage", `${method} is not allowed on ${path}`, `use one of: ${allowed.join(", ")}`, { details: { method, path, allow: allowed } }),
			405,
		);
		res.headers.set("Allow", allowed.join(", "));
		return res;
	};
}

/** Root's onError: an HTTPException with its own response keeps it; everything else is the envelope. */
export function onError(error: Error): Response {
	if (!(error instanceof HTTPException)) return errorResponse(error);
	if (error.res !== undefined) return error.getResponse();
	const cls = classOfStatus(error.status);
	const message = error.message !== "" ? error.message : `the request failed with status ${error.status}`;
	return errorResponse(new Failure(cls, message, nextSteps[cls] ?? "", { cause: error }), error.status);
}

function classOfStatus(status: number): FailureClass {
	switch (status) {
		case 401:
			return "auth";
		case 403:
			return "permission";
		case 404:
			return "not_found";
		case 409:
			return "conflict";
		case 408:
		case 504:
			return "timeout";
		case 502:
		case 503:
			return "remote";
		default:
			return status < 500 ? "usage" : "internal";
	}
}

/** Makes c.req.json reject a malformed body with a usage Failure (400) instead of a SyntaxError (500). */
export function jsonAsUsage(c: Context): void {
	const json = c.req.json.bind(c.req);
	c.req.json = (async () => {
		try {
			return await json();
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			throw new Failure("usage", `the request body is not valid JSON: ${error.message}`, "send a JSON body", { cause: error });
		}
	}) as typeof c.req.json;
}
