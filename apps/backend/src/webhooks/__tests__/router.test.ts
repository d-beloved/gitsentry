jest.mock("../pullRequest", () => ({ handlePR: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../checkRun", () => ({ handleCheckRun: jest.fn() }));
jest.mock("../installation", () => ({ handleInstallation: jest.fn() }));
jest.mock("../installationRepositories", () => ({ handleInstallationRepositories: jest.fn() }));
jest.mock("../repository", () => ({ handleRepository: jest.fn() }));
jest.mock("../githubAppAuthorization", () => ({ handleGithubAppAuthorization: jest.fn() }));
jest.mock("../issueComment", () => ({ handleIssueComment: jest.fn() }));
jest.mock("../../db/queries", () => ({
  claimWebhookKey: jest.fn().mockResolvedValue(true),
  releaseWebhookKey: jest.fn().mockResolvedValue(undefined),
}));

import crypto from "crypto";
import type { Request, Response } from "express";
import router from "../router";
import { handlePR } from "../pullRequest";
import { claimWebhookKey, releaseWebhookKey } from "../../db/queries";

const SECRET = "test-secret";

type Layer = { route?: { stack: { handle: (req: Request, res: Response) => Promise<void> }[] } };
const handler = (router.stack as Layer[]).find((l) => l.route)!.route!.stack[0].handle;

function delivery(id: string): { req: Request; res: Response } {
  const body = { action: "opened" };
  const rawBody = Buffer.from(JSON.stringify(body));
  const sig = "sha256=" + crypto.createHmac("sha256", SECRET).update(rawBody).digest("hex");
  const req = {
    body,
    rawBody,
    headers: { "x-hub-signature-256": sig, "x-github-event": "pull_request", "x-github-delivery": id },
  } as unknown as Request;
  const res = { sendStatus: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response;
  return { req, res };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GITHUB_WEBHOOK_SECRET = SECRET;
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe("webhook router — repeated deliveries", () => {
  it("handles a new delivery once and claims it by delivery ID", async () => {
    const { req, res } = delivery("d-1");
    await handler(req, res);

    expect(res.sendStatus).toHaveBeenCalledWith(202);
    expect(claimWebhookKey).toHaveBeenCalledWith("delivery:d-1");
    expect(handlePR).toHaveBeenCalledTimes(1);
  });

  it("skips a delivery ID that was already claimed", async () => {
    (claimWebhookKey as jest.Mock).mockResolvedValueOnce(false);
    const { req, res } = delivery("d-1");
    await handler(req, res);

    expect(res.sendStatus).toHaveBeenCalledWith(202);
    expect(handlePR).not.toHaveBeenCalled();
  });

  it("frees the claim when handling fails, so a manual redelivery can retry", async () => {
    (handlePR as jest.Mock).mockRejectedValueOnce(new Error("boom"));
    const { req, res } = delivery("d-2");
    await handler(req, res);

    expect(releaseWebhookKey).toHaveBeenCalledWith("delivery:d-2");
  });
});
