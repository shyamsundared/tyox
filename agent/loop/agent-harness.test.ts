import { describe, expect, test } from "bun:test";
import { errorType } from "./agent-harness";

describe("errorType", () => {
    test("a hung model request is a model timeout, not the run limit", () => {
        expect(errorType("The model didn't respond within 120 seconds. Try again.")).toBe("model_timeout");
    });

    test("the 5 minute run limit is a timeout", () => {
        expect(errorType("The agent hit its 5 minute limit. Try a smaller request.")).toBe("timeout");
    });

    test("turn and tool limits keep their own types", () => {
        expect(errorType("Agent stopped after 16 turns without finishing.")).toBe("turn_limit");
        expect(errorType("Agent stopped after 24 tool calls without finishing.")).toBe("tool_limit");
    });
});
