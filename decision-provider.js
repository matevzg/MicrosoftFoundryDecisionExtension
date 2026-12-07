export const microsoftFoundryDecisionProvider = {
  id: "microsoft-foundry-decisions",
  contractVersion: 2,
  async evaluate(batch, context) {
    context.signal.throwIfAborted();
    const { evaluateMicrosoftFoundryDecision } = await import("./decision-provider.runtime.js");
    context.signal.throwIfAborted();
    return evaluateMicrosoftFoundryDecision(batch, context);
  },
};
