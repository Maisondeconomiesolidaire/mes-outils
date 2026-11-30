/**
 * Repères de prix Klyd, tirés des ventes réelles.
 *
 * Les articles vendus sont regroupés par catégorie la plus précise (ex.
 * « Manteaux longs ») et, quand elle est connue, par matière principale (ex.
 * « laine ») : « 14 manteaux longs en laine vendus, entre 25 et 35 € selon
 * l'état ». Ce repère oriente le prix affiché dans la fiche article et le prix
 * proposé par l'analyse des photos.
 *
 * Prix retenu : le prix réellement encaissé (sinon le prix affiché). Les
 * ventes annulées (retour, remboursement) et les archives sont écartées.
 */
import { v } from "convex/values";
import { internalQuery, query } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { requireCrmPermission } from "./lib";

const SOLD_STATUSES = ["en_cours_envoi", "envoye", "gagne", "vendu"] as const;
/** Ordre d'affichage des états, du meilleur au moins bon. */
const CONDITIONS = ["Neuf avec étiquette", "Neuf sans étiquette", "Très bon état", "Bon état", "Satisfaisant"];
/** Matières reconnues dans le champ libre « matière » (la première trouvée l'emporte). */
const FIBRES: Array<[string, RegExp]> = [
  ["cachemire", /cachemire|cashmere/],
  ["mohair", /mohair/],
  ["alpaga", /alpaga|alpaca/],
  ["laine", /laine|wool|m[ée]rinos/],
  ["soie", /soie|silk/],
  ["lin", /\blin\b|linen/],
  ["cuir", /cuir|leather/],
  ["daim", /daim|su[eè]de/],
  ["jean", /jean|denim/],
  ["velours", /velours|corduroy|velvet/],
  ["coton", /coton|cotton/],
  ["viscose", /viscose|rayonne/],
  ["polyester", /polyester/],
  ["nylon", /nylon|polyamide/],
];

export function fibreOf(material?: string | null) {
  const value = material?.toLocaleLowerCase("fr-FR") ?? "";
  if (!value.trim()) return undefined;
  return FIBRES.find(([, pattern]) => pattern.test(value))?.[0];
}

type Sale = { price: number; condition: string; category: string; subcategory?: string; subsubcategory?: string; fibre?: string; id: string };

async function soldItems(ctx: QueryCtx): Promise<Sale[]> {
  const sales: Sale[] = [];
  for (const status of SOLD_STATUSES) {
    const rows: Doc<"klydeItems">[] = await ctx.db.query("klydeItems").withIndex("by_status", q => q.eq("status", status)).collect();
    for (const item of rows) {
      if (item.archivedAt !== undefined || item.returnKind) continue;
      const price = item.actualSalePrice || item.price;
      if (!price || price <= 0) continue;
      sales.push({ price, condition: item.condition, category: item.category, subcategory: item.subcategory, subsubcategory: item.subsubcategory, fibre: fibreOf(item.material), id: item._id });
    }
  }
  return sales;
}

function quantile(sorted: number[], q: number) {
  const position = (sorted.length - 1) * q;
  const base = Math.floor(position);
  const next = sorted[base + 1];
  return next === undefined ? sorted[base]! : sorted[base]! + (position - base) * (next - sorted[base]!);
}

/** Fourchette « habituelle » : quartiles dès 4 ventes (écarte les extrêmes), sinon min–max. */
function stats(sales: Sale[]) {
  const prices = sales.map(sale => sale.price).sort((a, b) => a - b);
  const round = (value: number) => Math.round(value);
  const usual = prices.length >= 4;
  const byCondition = CONDITIONS.map(condition => {
    const own = sales.filter(sale => sale.condition === condition).map(sale => sale.price).sort((a, b) => a - b);
    return own.length ? { condition, count: own.length, median: round(quantile(own, 0.5)), low: round(own[0]!), high: round(own[own.length - 1]!) } : null;
  }).filter((row): row is NonNullable<typeof row> => row !== null);
  return {
    count: prices.length,
    low: round(usual ? quantile(prices, 0.25) : prices[0]!),
    high: round(usual ? quantile(prices, 0.75) : prices[prices.length - 1]!),
    min: round(prices[0]!),
    max: round(prices[prices.length - 1]!),
    median: round(quantile(prices, 0.5)),
    byCondition,
  };
}

const MIN_SALES = 3;
type Target = { category?: string; subcategory?: string; subsubcategory?: string; material?: string; condition?: string; excludeId?: string };

/**
 * Repère de prix pour un article : ventes de la catégorie la plus précise
 * possible (et de la même matière s'il y en a assez), en élargissant tant
 * qu'il n'y a pas au moins 3 ventes comparables.
 */
export function suggestPrice(sales: Sale[], target: Target) {
  const pool = sales.filter(sale => sale.id !== target.excludeId);
  const fibre = fibreOf(target.material);
  const levels: Array<{ label: string; fibre?: string; match: (sale: Sale) => boolean }> = [];
  const deepest = target.subsubcategory ? { key: "subsubcategory" as const, value: target.subsubcategory } : target.subcategory ? { key: "subcategory" as const, value: target.subcategory } : null;
  if (deepest && fibre) levels.push({ label: deepest.value, fibre, match: sale => sale[deepest.key] === deepest.value && sale.fibre === fibre });
  if (deepest) levels.push({ label: deepest.value, match: sale => sale[deepest.key] === deepest.value });
  if (target.subsubcategory && target.subcategory) levels.push({ label: target.subcategory, match: sale => sale.subcategory === target.subcategory });
  if (target.category) levels.push({ label: target.category, match: sale => sale.category === target.category });
  for (const level of levels) {
    const matches = pool.filter(level.match);
    if (matches.length < MIN_SALES) continue;
    const summary = stats(matches);
    const sameCondition = target.condition ? summary.byCondition.find(row => row.condition === target.condition) : undefined;
    return {
      label: level.label,
      fibre: level.fibre ?? null,
      ...summary,
      condition: sameCondition && sameCondition.count >= 2 ? sameCondition : null,
      suggested: sameCondition && sameCondition.count >= 2 ? sameCondition.median : summary.median,
    };
  }
  return null;
}

const targetArgs = {
  category: v.optional(v.string()),
  subcategory: v.optional(v.string()),
  subsubcategory: v.optional(v.string()),
  material: v.optional(v.string()),
  condition: v.optional(v.string()),
  excludeId: v.optional(v.string()),
};

/** Fiche article : repère de prix d'après les articles similaires déjà vendus. */
export const priceSuggestion = query({
  args: targetArgs,
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, "klyde:stock", "read");
    if (!args.category) return null;
    return suggestPrice(await soldItems(ctx), args);
  },
});

/** Pour l'analyse des photos : même repère, sans contrôle d'accès (déjà fait par l'action). */
export const priceSuggestionInternal = internalQuery({
  args: targetArgs,
  handler: async (ctx, args) => (args.category ? suggestPrice(await soldItems(ctx), args) : null),
});

/** Rapports : fourchette de vente par catégorie (et par matière quand elle est connue). */
export const priceGuide = query({
  args: {},
  handler: async (ctx) => {
    await requireCrmPermission(ctx, "klyde:stock", "read");
    const sales = await soldItems(ctx);
    const groups = new Map<string, { category: string; label: string; fibre?: string; sales: Sale[] }>();
    for (const sale of sales) {
      const label = sale.subsubcategory ?? sale.subcategory ?? sale.category;
      // Une ligne « toutes matières », plus une ligne par matière connue.
      for (const fibre of sale.fibre ? [undefined, sale.fibre] : [undefined]) {
        const key = `${sale.category}|${label}|${fibre ?? ""}`;
        const group = groups.get(key) ?? { category: sale.category, label, fibre, sales: [] };
        group.sales.push(sale);
        groups.set(key, group);
      }
    }
    return [...groups.values()]
      .filter(group => group.sales.length >= 2)
      .map(group => ({ category: group.category, label: group.label, fibre: group.fibre ?? null, ...stats(group.sales) }))
      .sort((a, b) => a.label.localeCompare(b.label, "fr") || (a.fibre ? 1 : 0) - (b.fibre ? 1 : 0) || b.count - a.count);
  },
});
