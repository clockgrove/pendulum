// What the decision interface knows of the Vercel AI Gateway before its adapter (decider-vercel-ai-gateway.mjs) loads:
// its decider kind, the name a log line or doctor row gives it, where Pendulum's own key for it comes from, and the
// decision models Pendulum asks it by default (Vercel's model slugs). It imports nothing, so the settings (inputs.mjs)
// and the decider contract's registry (decider.mjs GATEWAY) read it without loading the adapter, which imports the
// gateway relay and through it inputs.mjs.

export const VERCEL_AI_GATEWAY = Object.freeze({
  /** The decider kind (decider.mjs openVendor's `vendor`), as an answer's `name` and a usage record's `decider` carry it. */
  kind: "vercel-ai-gateway",
  /** How a log line, a progress line or a doctor row names it. */
  label: "Vercel AI Gateway",
  /** Pendulum's own key for it: on Actions the `vercel_ai_gateway_key` input (inputs.mjs), off Actions this file in ~/.config/pendulum. */
  keyInput: "vercelAiGatewayKey",
  keyFile: "vercel-ai-gateway-key",
  /**
   * The default decision models, by Pendulum's model setting. `triage` (`triage_model`, and every decision call but the
   * drift advisory): 23/23 single-job reds and every flaky one caught in Pendulum's offline replay (#2504). `drift`
   * (`drift_model`): no false flag on 367 on-task checkpoints and 7 of 9 drift checkpoints caught at 0.7 (#2564).
   */
  models: Object.freeze({ triage: "perplexity/pplx-decider-v1.2", drift: "baseten/elephant-1" }),
});
