/// <reference types="vite/client" />
import { afterEach, expect, test, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";

const modules = import.meta.glob("./**/*.ts");
afterEach(() => { vi.unstubAllEnvs(); });

function setup() {
  vi.stubEnv("ADMIN_EMAILS", "admin@example.com");
  const t = convexTest(schema, modules);
  return { t, admin: t.withIdentity({ subject: "admin", email: "admin@example.com" }) };
}
const base = { photos: [], title: "Manteau", description: "", category: "Vêtements", subcategory: "Manteaux", subsubcategory: "Manteaux longs", quantity: 1, createdAt: 1, updatedAt: 1 };

test("price range of similar sold items (same category and material), by condition", async () => {
  const { t, admin } = setup();
  await t.run(async ctx => {
    for (const [price, condition] of [[25, "Bon état"], [28, "Bon état"], [30, "Très bon état"], [32, "Très bon état"], [35, "Très bon état"]] as const) {
      await ctx.db.insert("klydeItems", { ...base, material: "100% laine", condition, status: "gagne", actualSalePrice: price });
    }
    // Autre matière, retour et article non vendu : écartés du repère « laine ».
    await ctx.db.insert("klydeItems", { ...base, material: "Polyester", condition: "Bon état", status: "gagne", actualSalePrice: 10 });
    await ctx.db.insert("klydeItems", { ...base, material: "Laine", condition: "Bon état", status: "gagne", actualSalePrice: 90, returnKind: "remboursement" });
    await ctx.db.insert("klydeItems", { ...base, material: "Laine", condition: "Bon état", status: "en_ligne", price: 80 });
  });
  const guide = await admin.query(api.klydePricing.priceSuggestion, { category: "Vêtements", subcategory: "Manteaux", subsubcategory: "Manteaux longs", material: "Laine mélangée", condition: "Très bon état" });
  expect(guide).toMatchObject({ label: "Manteaux longs", fibre: "laine", count: 5, low: 28, high: 32, suggested: 32 });
  const rows = await admin.query(api.klydePricing.priceGuide, {});
  expect(rows.find(row => row.label === "Manteaux longs" && row.fibre === "laine")).toMatchObject({ count: 5, min: 25, max: 35 });
  expect(rows.find(row => row.label === "Manteaux longs" && !row.fibre)).toMatchObject({ count: 6 });
});

test("same sale: basket price split across items to the cent, shipping moves the whole basket", async () => {
  const { t, admin } = setup();
  const [a, b, c] = await t.run(async ctx => Promise.all([10, 20, 15].map(price => ctx.db.insert("klydeItems", { ...base, condition: "Bon état", status: "en_ligne", price }))));
  await admin.mutation(api.klyde.recordBundleSale, { ids: [a, b, c], total: 40 });
  const items = await t.run(ctx => Promise.all([a, b, c].map(id => ctx.db.get(id))));
  expect(items.map(item => item!.actualSalePrice)).toEqual([8.89, 17.78, 13.33]);
  expect(items.reduce((sum, item) => sum + Math.round(item!.actualSalePrice! * 100), 0)).toBe(4000);
  expect(items.every(item => item!.status === "en_cours_envoi" && item!.saleBundleId === items[0]!.saleBundleId && item!.saleBundleTotal === 40)).toBe(true);
  await t.run(ctx => ctx.db.patch(a, { trackingNotes: "Colissimo 8A123" }));
  await admin.mutation(api.klyde.advanceWorkflow, { id: a, status: "envoye" });
  const shipped = await t.run(ctx => Promise.all([b, c].map(id => ctx.db.get(id))));
  expect(shipped.every(item => item!.status === "envoye" && item!.trackingNotes === "Colissimo 8A123")).toBe(true);
  await expect(admin.mutation(api.klyde.recordBundleSale, { ids: [a, b], total: 10 })).rejects.toThrow();
});

test("sale date: chosen when marking sold, kept when the price is corrected later", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-01T09:00:00Z"));
  const { t, admin } = setup();
  const id = await t.run(ctx => ctx.db.insert("klydeItems", { ...base, condition: "Bon état", status: "en_ligne", price: 30, actualSalePrice: 25 }));
  await admin.mutation(api.klyde.advanceWorkflow, { id, status: "en_cours_envoi", saleDate: "2026-11-28" });
  const day = (time?: number) => new Date(time!).toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
  expect(day((await t.run(ctx => ctx.db.get(id)))!.saleRecordedAt)).toBe("2026-11-28");
  const item = (await t.run(ctx => ctx.db.get(id)))!;
  const payload = { id, photos: [] as never[], title: item.title, description: "", category: item.category, condition: item.condition, price: 30, actualSalePrice: 27 };
  // Correction du prix en décembre, sans toucher la date : la vente reste en novembre.
  await t.run(async ctx => { await ctx.db.patch(id, { photos: [await ctx.storage.store(new Blob(["x"]))] }); });
  const photos = (await t.run(ctx => ctx.db.get(id)))!.photos;
  await admin.mutation(api.klyde.update, { ...payload, photos, saleDate: "2026-11-28" });
  expect(day((await t.run(ctx => ctx.db.get(id)))!.saleRecordedAt)).toBe("2026-11-28");
  // Ancienne vente sans date enregistrée : une modification ne la fait plus changer de mois.
  await t.run(ctx => ctx.db.patch(id, { saleRecordedAt: undefined, updatedAt: Date.parse("2026-11-15T10:00:00Z") }));
  await admin.mutation(api.klyde.update, { ...payload, photos });
  expect(day((await t.run(ctx => ctx.db.get(id)))!.saleRecordedAt)).toBe("2026-11-15");
  // Date corrigée à la main.
  await admin.mutation(api.klyde.update, { ...payload, photos, saleDate: "2026-11-03" });
  expect(day((await t.run(ctx => ctx.db.get(id)))!.saleRecordedAt)).toBe("2026-11-03");
  await expect(admin.mutation(api.klyde.update, { ...payload, photos, saleDate: "2027-01-10" })).rejects.toThrow();
  vi.useRealTimers();
});
