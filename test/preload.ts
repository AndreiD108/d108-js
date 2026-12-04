// Test runs never send spans or metrics to the real agent; a case of telemetry sets it to "false".
process.env.OTEL_SDK_DISABLED = "true";
