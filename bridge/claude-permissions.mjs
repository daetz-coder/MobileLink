import { mobileRequests } from "./t3-requests.mjs";

export function claudePermissionRequests(threadId, turnId, stdin) {
  const projection = mobileRequests();
  const pending = new Map();
  function send(id, response) {
    if (stdin.destroyed || stdin.writableEnded) throw Error("This Claude Code request has already closed.");
    stdin.write(JSON.stringify({ type: "control_response", response: {
      subtype: "success", request_id: id, response,
    } }) + "\n");
  }

  return {
    summary: () => projection.summaries()[0]?.request ?? null,
    project: (snapshot) => projection.project(snapshot),
    observe(frame) {
      const id = frame.request_id;
      if (typeof id !== "string" || !id) return false;
      if (frame.type === "control_cancel_request") {
        if (!pending.delete(id)) return false;
        projection.observe({ method: "serverRequest/resolved", params: { requestId: id } });
        return true;
      }
      if (frame.type !== "control_request" || frame.request?.subtype !== "can_use_tool" || pending.has(id)) return false;
      const { tool_name: tool, tool_use_id: toolUseID, input: rawInput, decision_reason } = frame.request;
      const input = rawInput && typeof rawInput === "object" ? rawInput : {};
      const questions = tool === "AskUserQuestion" && Array.isArray(input.questions) ? input.questions : null;
      if (questions && (!questions.length || questions.some((question) =>
        typeof question?.question !== "string" || !question.question))) {
        send(id, { behavior: "deny", message: "The question could not be shown.", toolUseID });
        return false;
      }
      pending.set(id, { toolUseID, input, questions });
      const params = { threadId, turnId };
      if (questions) {
        params.questions = questions.map((question, index) => ({
          id: String(index),
          header: question.header || "",
          question: question.question,
          multiSelect: question.multiSelect === true,
          options: Array.isArray(question.options) ? question.options.map((option) => ({
            label: option?.label, description: option?.description,
          })) : [],
        }));
      } else {
        params.command = tool + "\n" + JSON.stringify(input, null, 2).slice(0, 8000);
        if (typeof decision_reason === "string") {
          params.reason = decision_reason.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").slice(0, 2000);
        }
      }
      projection.observe({ id, method: questions ? "item/tool/requestUserInput" : "item/commandExecution/requestApproval", params });
      return true;
    },
    respond(command) {
      const entry = pending.get(command.requestId);
      if (!entry) throw Error("This Claude Code request has already closed.");
      if (entry.questions && Object.keys(command.attachmentsByQuestionId ?? {}).length) {
        throw Error("This Claude Code question accepts text only.");
      }
      projection.respond({
        respond(id, response) {
          if (entry.questions) {
            const answers = Object.fromEntries(entry.questions.map(({ question }, index) =>
              [question, response.answers[String(index)].answers.join(", ")]));
            send(id, { behavior: "allow", updatedInput: { ...entry.input, answers }, toolUseID: entry.toolUseID });
          } else {
            const result = response.decision === "accept" ? { behavior: "allow", updatedInput: entry.input } :
              { behavior: "deny", message: "The user declined this tool request." };
            send(id, { ...result, toolUseID: entry.toolUseID });
          }
        },
      }, command);
      pending.delete(command.requestId);
    },
  };
}
