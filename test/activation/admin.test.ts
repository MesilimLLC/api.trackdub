import { describe, it, expect } from "vitest";
import app from "@/activation/index";
import { bindings, seedLicense } from "./helpers";

describe("POST /admin/licenses", () => {
  it("rejects a request without an admin token", async () => {
    const res = await app.request(
      "/admin/licenses",
      { method: "POST", body: JSON.stringify({ email: "buyer@example.com" }) },
      bindings,
    );
    expect(res.status).toBe(403);
  });

  it("mints a license and returns the plaintext key exactly once", async () => {
    const res = await app.request(
      "/admin/licenses",
      {
        method: "POST",
        headers: { authorization: `Bearer ${bindings.ADMIN_API_TOKEN}` },
        body: JSON.stringify({ email: "buyer@example.com", maxMachines: 3 }),
      },
      bindings,
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as { licenseKey: string; licenseId: string };
    expect(body.licenseKey).toMatch(/^TDUB-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(body.licenseId).toBeTruthy();

    // The minted key activates against the configured seat cap.
    const activateRes = await app.request(
      "/activate",
      { method: "POST", body: JSON.stringify({ key: body.licenseKey, fingerprint: "a".repeat(64) }) },
      bindings,
    );
    expect(activateRes.status).toBe(200);
  });

  it("rejects an invalid body with 400", async () => {
    const res = await app.request(
      "/admin/licenses",
      {
        method: "POST",
        headers: { authorization: `Bearer ${bindings.ADMIN_API_TOKEN}` },
        body: JSON.stringify({ email: "not-an-email" }),
      },
      bindings,
    );
    expect(res.status).toBe(400);
  });
});

describe("license features admin routes", () => {
  const adminHeaders = () => ({ authorization: `Bearer ${bindings.ADMIN_API_TOKEN}` });
  const featureRows = async (licenseId: string) =>
    (
      await bindings.DB.prepare("SELECT feature FROM license_features WHERE license_id = ? ORDER BY feature")
        .bind(licenseId)
        .all<{ feature: string }>()
    ).results.map((r) => r.feature);

  it("rejects grant and revoke without the admin token", async () => {
    const { licenseId } = await seedLicense();
    const put = await app.request(
      `/admin/licenses/${licenseId}/features/nvidia_lipsync`,
      { method: "PUT", headers: { authorization: "Bearer wrong-token-wrong-token" } },
      bindings,
    );
    const del = await app.request(`/admin/licenses/${licenseId}/features/nvidia_lipsync`, { method: "DELETE" }, bindings);
    expect(put.status).toBe(403);
    expect(del.status).toBe(403);
    expect(await featureRows(licenseId)).toEqual([]);
  });

  it("grants idempotently and revokes", async () => {
    const { licenseId } = await seedLicense();
    for (let i = 0; i < 2; i++) {
      const res = await app.request(
        `/admin/licenses/${licenseId}/features/nvidia_lipsync`,
        { method: "PUT", headers: adminHeaders(), body: JSON.stringify({ note: "order 123" }) },
        bindings,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ licenseId, feature: "nvidia_lipsync", enabled: true });
    }
    expect(await featureRows(licenseId)).toEqual(["nvidia_lipsync"]);
    const revoked = await app.request(
      `/admin/licenses/${licenseId}/features/nvidia_lipsync`,
      { method: "DELETE", headers: adminHeaders() },
      bindings,
    );
    expect(revoked.status).toBe(200);
    expect(await featureRows(licenseId)).toEqual([]);
  });

  it("rejects an unknown feature with 400 and an unknown license with 404", async () => {
    const { licenseId } = await seedLicense();
    const unknownFeature = await app.request(
      `/admin/licenses/${licenseId}/features/not_a_feature`,
      { method: "PUT", headers: adminHeaders() },
      bindings,
    );
    expect(unknownFeature.status).toBe(400);
    const unknownLicense = await app.request(
      `/admin/licenses/${crypto.randomUUID()}/features/nvidia_lipsync`,
      { method: "PUT", headers: adminHeaders() },
      bindings,
    );
    expect(unknownLicense.status).toBe(404);
    const unknownLicenseDelete = await app.request(
      `/admin/licenses/${crypto.randomUUID()}/features/nvidia_lipsync`,
      { method: "DELETE", headers: adminHeaders() },
      bindings,
    );
    expect(unknownLicenseDelete.status).toBe(404);
  });
});
