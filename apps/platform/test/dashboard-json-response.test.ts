import { describe, expect, it } from "vitest";
import { readDashboardJson } from "../client/json-response";

describe("dashboard JSON responses", () => {
  it("reports a plain-text Cloud Run 503 without exposing a JSON parsing error", async () => {
    await expect(
      readDashboardJson(new Response("Service Unavailable", { status: 503 })),
    ).rejects.toMatchObject({
      status: 503,
      message: "The dashboard is temporarily unavailable (HTTP 503).",
    });
  });

  it("preserves structured API errors and successful payloads", async () => {
    const error = "This project already has an active test";
    await expect(
      readDashboardJson(Response.json({ error }, { status: 409 })),
    ).rejects.toMatchObject({ status: 409, message: error });
    await expect(readDashboardJson(Response.json({ id: "saved-check" }))).resolves.toEqual({
      id: "saved-check",
    });
  });

  it("reports unexpected HTML without displaying its body", async () => {
    await expect(
      readDashboardJson(new Response("<html>Sign in through the gateway</html>")),
    ).rejects.toMatchObject({
      status: 200,
      message: "The dashboard returned an unexpected response (HTTP 200).",
    });
  });
});
