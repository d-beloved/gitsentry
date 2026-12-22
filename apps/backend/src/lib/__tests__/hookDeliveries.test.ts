// Uses the real GitHub client: it parses the reply itself, which is where long IDs get rounded.
import {generateKeyPairSync} from "crypto";

const ID = "3861080858014253056";
const realFetch = globalThis.fetch;
const urls: string[] = [];

beforeAll(() => {
  const {privateKey} = generateKeyPairSync("rsa", {modulusLength: 2048});
  const pem = privateKey.export({type: "pkcs1", format: "pem"}).toString();
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = Buffer.from(pem).toString("base64");
  globalThis.fetch = (async (url: string) => {
    urls.push(String(url));
    const body = String(url).includes(`/deliveries/${ID}`)
      ? `{"id":${ID},"request":{"payload":{"action":"opened"}}}`
      : `[{"id":${ID},"guid":"g","status_code":403,"event":"pull_request","action":"opened","repository_id":7}]`;
    return new Response(body, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        link: '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=v1_abc>; rel="next"',
      },
    });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

it("keeps every digit of a delivery ID, from the log to the request for it", async () => {
  const {listHookDeliveries, getHookPayload} = await import("../github");

  const {deliveries, next} = await listHookDeliveries();
  expect(deliveries).toEqual([expect.objectContaining({id: ID, guid: "g", status_code: 403, repository_id: 7})]);
  expect(next).toBe("v1_abc");

  await expect(getHookPayload(deliveries[0].id)).resolves.toEqual({action: "opened"});
  expect(urls.at(-1)).toMatch(new RegExp(`/app/hook/deliveries/${ID}$`));
});
