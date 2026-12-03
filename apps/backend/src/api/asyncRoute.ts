import type {Request, Response, RequestHandler} from "express";

// Express 4 ignores rejected handler promises; turn them into a logged 500.
export function asyncRoute(
  label: string,
  handler: (req: Request, res: Response) => Promise<void>,
): RequestHandler {
  return (req, res) => {
    handler(req, res).catch((err: unknown) => {
      console.error(`[${label}] unhandled error:`, err);
      if (!res.headersSent) res.status(500).json({error: "Internal error"});
    });
  };
}
