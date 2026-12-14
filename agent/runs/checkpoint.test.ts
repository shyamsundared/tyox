import { describe, expect, test } from "bun:test";
import type { Step } from "../types";
import { newCheckpoint, nextAction } from "./checkpoint";

const user = (text: string) => ({ type: "user_input", content: [{ type: "text", text }] }) as Step;
const call = (id: string, name = "Write_File") => ({ type: "function_call", id, name, arguments: {} }) as Step;
const result = (id: string) => ({ type: "function_result", call_id: id, name: "Write_File", result: { output: "ok" } }) as Step;
const output = (text: string) => ({ type: "model_output", content: [{ type: "text", text }] }) as Extract<Step, { type: "model_output" }>;

describe("nextAction: where a run continues from its checkpoint", () => {
    test("a new run asks the model first", () => {
        expect(nextAction(newCheckpoint([user("build a todo app")])).kind).toBe("call_model");
    });

    test("steps from the last model response are handled before calling the model again", () => {
        const checkpoint = newCheckpoint([user("hi")]);
        checkpoint.pending = [call("a"), call("b")];
        expect(nextAction(checkpoint)).toEqual({ kind: "handle_step", step: call("a") });
    });

    test("after every tool result is in, the model is called again", () => {
        const checkpoint = newCheckpoint([user("hi"), call("a"), result("a")]);
        expect(nextAction(checkpoint).kind).toBe("call_model");
    });

    test("an interrupted bash call is dealt with before anything else", () => {
        const checkpoint = newCheckpoint([user("hi"), call("a", "Bash")]);
        checkpoint.inFlightCall = { id: "a", name: "Bash" };
        checkpoint.pending = [call("b")];
        expect(nextAction(checkpoint)).toEqual({ kind: "interrupted_call", call: { id: "a", name: "Bash" } });
    });

    test("a crash after the final answer resumes in the finish phase, without calling the model", () => {
        const checkpoint = newCheckpoint([user("hi"), output("Done!")]);
        expect(nextAction(checkpoint)).toEqual({ kind: "finish", step: output("Done!") });
    });

    test("a repair request after a failed validation sends the run back to the model", () => {
        const checkpoint = newCheckpoint([user("hi"), output("Done!"), user("validation failed, fix it")]);
        expect(nextAction(checkpoint).kind).toBe("call_model");
    });
});
