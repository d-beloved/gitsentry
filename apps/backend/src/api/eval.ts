// Admin-triggered scanner eval. Runs here, not in the web app, because a full
// sweep takes minutes — past a serverless function's ceiling.
import express, {Request, Response} from "express";
import {requireInternalKey} from "./internalAuth";
import {runEval, loadFixtures} from "../../../../eval/harness";
import {
  getProvider,
  aiEnv,
  OpenAICompatProvider,
} from "../../../../packages/ai-provider";
import {
  createEvalRun,
  saveEvalCase,
  completeEvalRun,
  recordAiUsage,
  failEvalRun,
  evalRunInFlight,
} from "../db/queries";
import {asyncRoute} from "./asyncRoute";

const router = express.Router();

const verifyInternalKey = requireInternalKey("eval");

/** Config the run executed under; a score means nothing without its setup. */
function currentConfig() {
  const provider = getProvider();
  return {
    provider: provider.name,
    model: aiEnv("SCAN_MODEL") ?? "unknown",
    verifierEnabled: process.env.VERIFY_FINDINGS !== "off",
    structuredMode:
      provider instanceof OpenAICompatProvider ? provider.structuredMode : null,
  };
}

router.post(
  "/",
  verifyInternalKey,
  asyncRoute("eval", async (req: Request, res: Response): Promise<void> => {
    const {label} = req.body as {label?: string};

    if (await evalRunInFlight()) {
      res.status(409).json({
        error: "An eval run is already in progress",
      });
      return;
    }

    let fixturesTotal: number;
    try {
      fixturesTotal = loadFixtures().length;
    } catch (err) {
      // Missing fixtures is a deployment problem; don't create a run row for it.
      res.status(500).json({error: (err as Error).message});
      return;
    }

    const config = currentConfig();
    let runId: string;
    try {
      runId = await createEvalRun({
        label: label?.trim() || null,
        ...config,
        fixturesTotal,
      });
    } catch (err) {
      res.status(500).json({error: (err as Error).message});
      return;
    }

    // Respond before the sweep starts so a proxy timeout can't lose the run id.
    res.status(202).json({runId, fixturesTotal, ...config});

    void runSweep(runId, config.model);
  }),
);

// Every throw must be caught: an unhandled rejection would kill the worker mid-scan.
async function runSweep(runId: string, model: string): Promise<void> {
  console.log(`[eval] run ${runId} started`);
  try {
    let done = 0;
    const result = await runEval(async (c) => {
      done++;
      await saveEvalCase(runId, c, done);
      // Per case, so a run that dies partway still books what it spent.
      await recordAiUsage({surface: "eval", model, tokensIn: c.tokensIn, tokensOut: c.tokensOut});
    });
    await completeEvalRun(runId, result);
    console.log(
      `[eval] run ${runId} complete — ${result.detected}/${result.expectedTotal} recall, ` +
        `${result.cleanFPs} clean FPs, ${(result.durationMs / 1000).toFixed(0)}s`,
    );
  } catch (err) {
    console.error(`[eval] run ${runId} failed:`, err);
    await failEvalRun(runId, (err as Error).message ?? String(err)).catch((e: Error) =>
      console.error(`[eval] failEvalRun(${runId}) failed:`, e.message),
    );
  }
}

export default router;
