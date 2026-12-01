import { ensureOrderTransport } from "./meslogistic";
/**
 * Bâtire — matériaux du bâtiment de seconde main.
 *
 * Même trio que la Recyclerie : une boutique en ligne, une vitrine kiosque et
 * un CRM. La différence tient à la marchandise. Un objet de brocante se compte
 * à l'unité ; un matériau se vend au mètre cube, à la tonne ou à la palette,
 * porte des dimensions, une matière, des normes, et se range à un emplacement
 * précis dans un dépôt. Ces champs ne sont pas décoratifs : sans unité de
 * vente, ni le prix ni le stock ne veulent dire quoi que ce soit.
 */
import { ConvexError, v } from "convex/values";
import { action, env, internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "./_generated/server";
import { thumbnailUrl } from "./thumbnails";
import { api, internal } from "./_generated/api";
import {
  accessAllows,
  hasCrmPermission,
  requireCrmPermission,
  requireUser,
  formatUserName,
} from "./lib";
import { recycappSecretKey, stripeRequest } from "./stripe";
import { sendBillingDocMail } from "./batireEmails";
import { checkoutCustomer, vatTaxRate, withVat } from "./batireStripeInvoices";
import { CART_HOLD_MS, consumeHold, releaseHold } from "./batireCart";
import { btCondition, btMaterialStatus, btUnit } from "./schema";

const PAGE_MATERIAUX = "batire:materiaux";
export const PAGE_DEMANDES = "batire:demandes";
/** Toute famille de mobilier est vendue par la Recyclerie. */
function isRecyclerieFurniture(category: string) {
  return category.trim().toLocaleLowerCase("fr-FR").startsWith("mobilier");
}

/**
 * Mobilier → compte Stripe Recyclerie. Tout le reste → compte Stripe
 * MATERIOSOL / Déchet'Lab, dont la clé est administrée par Bennes Pro.
 */
function stripeKeyForCategory(category: string) {
  if (isRecyclerieFurniture(category)) return recycappSecretKey();
  if (!env.BENNESPRO_STRIPE_SECRET_KEY) {
    throw new ConvexError(
      "Paiement en ligne indisponible : la clé Stripe MATERIOSOL / Déchet'Lab n'est pas configurée côté Convex.",
    );
  }
  return env.BENNESPRO_STRIPE_SECRET_KEY;
}
export function stripeProviderForCategory(category: string): "recycapp" | "bennespro" {
  return isRecyclerieFurniture(category) ? "recycapp" : "bennespro";
}

/** Photos et fiche technique signées : un identifiant de stockage ne s'ouvre pas. */
async function withPhotoUrls(ctx: QueryCtx, material: Doc<"btMaterials">) {
  const photoUrls = await Promise.all(material.photos.map((id) => ctx.storage.getUrl(id)));
  return {
    ...material,
    photoUrls: photoUrls.filter((url): url is string => Boolean(url)),
    thumbUrl: material.photos[0] ? await thumbnailUrl(ctx, material.photos[0]) : null,
    datasheetUrl: material.datasheet ? await ctx.storage.getUrl(material.datasheet) : null,
  };
}

/* ─── Catalogue, côté équipe ───────────────────────────────────────────────── */

export const listMaterials = query({
  args: { search: v.optional(v.string()), status: v.optional(btMaterialStatus) },
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "read");
    const materials = args.status
      ? await ctx.db
          .query("btMaterials")
          .withIndex("by_status", (q) => q.eq("status", args.status!))
          .order("desc")
          .collect()
      : await ctx.db.query("btMaterials").order("desc").collect();

    const search = args.search?.trim().toLowerCase();
    const filtered = search
      ? materials.filter((material) =>
          [
            material.title,
            material.description,
            material.category,
            material.family,
            material.subcategory,
            material.brand,
            material.modelReference,
            material.material,
            material.qrReference,
            material.reference,
            material.location,
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase()
            .includes(search),
        )
      : materials;

    return await Promise.all(filtered.map((material) => withPhotoUrls(ctx, material)));
  },
});

export const getMaterial = query({
  args: { id: v.id("btMaterials") },
  handler: async (ctx, { id }) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "read");
    const material = await ctx.db.get(id);
    return material ? await withPhotoUrls(ctx, material) : null;
  },
});

const materialFields = {
  title: v.string(),
  description: v.string(),
  category: v.string(),
  family: v.optional(v.string()),
  subcategory: v.optional(v.string()),
  condition: btCondition,
  unit: btUnit,
  quantity: v.number(),
  price: v.number(),
  priceHt: v.optional(v.number()),
  originalPrice: v.optional(v.number()),
  packaging: v.optional(v.string()),
  lengthCm: v.optional(v.number()),
  widthCm: v.optional(v.number()),
  heightCm: v.optional(v.number()),
  thicknessMm: v.optional(v.number()),
  weightKg: v.optional(v.number()),
  brand: v.optional(v.string()),
  modelReference: v.optional(v.string()),
  material: v.optional(v.string()),
  color: v.optional(v.string()),
  standards: v.optional(v.string()),
  technicalNotes: v.optional(v.string()),
  depot: v.optional(v.string()),
  location: v.optional(v.string()),
  photos: v.array(v.id("_storage")),
  qrReference: v.optional(v.string()),

  /* Fiche réemploi : tout est facultatif, la fiche reste publiable sans. */
  reference: v.optional(v.string()),
  origin: v.optional(v.string()),
  profiles: v.optional(v.array(v.string())),
  materials: v.optional(v.array(v.string())),
  diameterCm: v.optional(v.number()),
  dimensionUnit: v.optional(v.string()),
  availableFrom: v.optional(v.number()),
  availableUntil: v.optional(v.number()),
  reusePotential: v.optional(v.number()),
  repurposePotential: v.optional(v.number()),
  recyclingPotential: v.optional(v.number()),
  recoveryPotential: v.optional(v.number()),
  disposalPotential: v.optional(v.number()),
  assemblyMode: v.optional(v.string()),
  transportTerms: v.optional(v.string()),
  packagingTerms: v.optional(v.string()),
  storageTerms: v.optional(v.string()),
  accessTerms: v.optional(v.string()),
  hazardousSubstances: v.optional(v.string()),
  typology: v.optional(v.string()),
  wasteCode: v.optional(v.string()),
  carbonFootprintKg: v.optional(v.number()),
  landfillCost: v.optional(v.number()),
  datasheet: v.optional(v.id("_storage")),
  datasheetName: v.optional(v.string()),
  internalNote: v.optional(v.string()),

  aiConfidence: v.optional(v.number()),
  aiNotes: v.optional(v.string()),
};

/** Une note d'étoiles vaut 1 à 5, ou rien du tout. */
function stars(value: unknown) {
  const parsed = Math.round(Number(value));
  if (!Number.isFinite(parsed) || parsed < 1) return undefined;
  return Math.min(5, parsed);
}

/**
 * Une fiche en ligne sans prix ne s'affiche nulle part : la boutique l'écarte,
 * sa page publique répond « introuvable » et l'équipe la croit publiée. On le
 * dit au moment de l'enregistrement plutôt que de laisser la fiche disparaître.
 */
function assertPublishable(published: boolean, price: number) {
  if (published && price <= 0) {
    throw new ConvexError(
      "Indiquez un prix avant de mettre la fiche en ligne : sans prix, elle reste invisible en boutique.",
    );
  }
}

/** TVA appliquée aux ventes Bâtire : les prix catalogue sont TTC. */
export const BATIRE_VAT_RATE = 0.2;
const round2 = (value: number) => Math.round(value * 100) / 100;
/** Prix HT d'un prix TTC (TVA 20 %), au centime. */
export const priceHtOf = (ttc: number) => round2(ttc / (1 + BATIRE_VAT_RATE));

/**
 * Prix HT cohérent avec le TTC : celui saisi s'il redonne bien le TTC
 * (saisie côté HT), sinon recalculé depuis le TTC.
 */
function consistentPriceHt(price: number, priceHt: unknown) {
  const ht = Number(priceHt);
  return Number.isFinite(ht) && ht >= 0 && Math.abs(round2(ht * (1 + BATIRE_VAT_RATE)) - price) < 0.005 ? round2(ht) : priceHtOf(price);
}

/** Champs normalisés : un prix ou un stock négatif n'a pas de sens. */
function normalizeMaterial(args: Record<string, unknown>) {
  const price = Math.max(0, Number(args.price) || 0);
  const priceHt = consistentPriceHt(price, args.priceHt);
  const quantity = Math.max(0, Number(args.quantity) || 0);
  // Un prix barré inférieur ou égal au prix de vente n'affiche aucune remise :
  // on le laisse tomber plutôt que de barrer un chiffre plus bas.
  const rawOriginal = Math.max(0, Number(args.originalPrice) || 0);
  const originalPrice = rawOriginal > price ? rawOriginal : undefined;
  // Les matières viennent d'une liste à choix multiple ; `material` reste
  // alimenté en texte, car la recherche, la boutique et l'import Excel le
  // lisent encore. Deux champs, une seule saisie.
  const list = Array.isArray(args.materials)
    ? [...new Set((args.materials as string[]).map((value) => value.trim()).filter(Boolean))]
    : undefined;
  const material = list?.length ? list.join(", ") : (args.material as string | undefined);
  return {
    ...args,
    price,
    priceHt,
    originalPrice,
    quantity,
    materials: list,
    material,
    reusePotential: stars(args.reusePotential),
    repurposePotential: stars(args.repurposePotential),
    recyclingPotential: stars(args.recyclingPotential),
    recoveryPotential: stars(args.recoveryPotential),
    disposalPotential: stars(args.disposalPotential),
  };
}

/**
 * Prévient les clients dont la recherche vise ce matériau.
 *
 * Trois garde-fous : le lot doit être visible en boutique, l'envoi n'a lieu
 * qu'une fois par lot (`searchAlertsSentAt`), et la recherche doit être
 * ANTÉRIEURE au matériau — le stock déjà en ligne au moment de la demande,
 * le client vient de le parcourir, il n'a pas à recevoir un email pour lui.
 */
async function notifySearchAlerts(ctx: MutationCtx, materialId: Id<"btMaterials">) {
  const material = await ctx.db.get(materialId);
  if (!material) return;
  // La règle est celle de `listPublicMaterials`, prix compris : une fiche sans
  // prix n'existe pas en boutique, et prévenir quelqu'un d'un lot qu'il ne peut
  // pas ouvrir lui envoie un lien mort. Tant qu'elle n'est pas visible, on ne
  // pose pas non plus le drapeau — l'alerte partira quand elle le deviendra.
  if (material.published !== true) return;
  if (material.status !== "disponible" || material.price <= 0) return;
  if (material.searchAlertsSentAt) return;

  const now = Date.now();
  const alerts = await ctx.db
    .query("btSearchAlerts")
    .withIndex("by_category", (q) => q.eq("category", material.category))
    .collect();
  const matching = alerts.filter(
    (alert) =>
      (!alert.until || alert.until >= now) &&
      alert.createdAt < material.createdAt &&
      (!alert.family || alert.family === material.family) &&
      (!alert.subcategory || alert.subcategory === material.subcategory),
  );

  // Le drapeau se pose même sans destinataire : republier un lot ne doit pas
  // relancer la recherche des clients inscrits entre-temps.
  await ctx.db.patch(materialId, { searchAlertsSentAt: now });
  if (matching.length === 0) return;

  for (const alert of matching) {
    await ctx.db.patch(alert._id, {
      lastNotifiedAt: now,
      matchCount: (alert.matchCount ?? 0) + 1,
    });
  }

  await ctx.scheduler.runAfter(0, internal.batireEmails.sendSearchAlert, {
    materialId: String(materialId),
    title: material.title,
    category: material.category,
    family: material.family,
    subcategory: material.subcategory,
    price: material.price,
    unit: material.unit,
    // Un lot annoncé pour plus tard mérite le même email, à condition d'y lire
    // la date : le client saura quand venir plutôt que de se déplacer pour rien.
    availableFrom: material.availableFrom,
    imageStorageId: material.photos[0] ? String(material.photos[0]) : undefined,
    recipients: matching.map((alert) => ({
      email: alert.email,
      name: alert.name,
      wanted: [alert.category, alert.family, alert.subcategory].filter(Boolean).join(" › "),
    })),
  });
}

/* ─── « Je recherche » : les demandes des clients ──────────────────────────── */

export const createSearchAlert = mutation({
  args: {
    category: v.string(),
    family: v.optional(v.string()),
    subcategory: v.optional(v.string()),
    until: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await requireUser(ctx);
    const category = args.category.trim();
    if (!category) throw new ConvexError("Choisissez au moins une catégorie.");
    const email = (identity.email ?? "").toLowerCase();
    if (!email) throw new ConvexError("Votre compte n'a pas d'adresse email.");

    // Deux fois la même branche ne sert à rien : on prolonge la recherche
    // existante plutôt que d'envoyer deux emails pour un seul lot.
    const existing = await ctx.db
      .query("btSearchAlerts")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", identity.subject))
      .collect();
    const twin = existing.find(
      (alert) =>
        alert.category === category &&
        (alert.family ?? "") === (args.family?.trim() ?? "") &&
        (alert.subcategory ?? "") === (args.subcategory?.trim() ?? ""),
    );
    if (twin) {
      await ctx.db.patch(twin._id, { until: args.until });
      return twin._id;
    }

    return await ctx.db.insert("btSearchAlerts", {
      clerkId: identity.subject,
      email,
      name: formatUserName(identity),
      category,
      family: args.family?.trim() || undefined,
      subcategory: args.subcategory?.trim() || undefined,
      until: args.until,
      createdAt: Date.now(),
    });
  },
});

/** Les recherches du client connecté, la plus récente en tête. */
export const mySearchAlerts = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    return await ctx.db
      .query("btSearchAlerts")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", identity.subject))
      .order("desc")
      .collect();
  },
});

export const removeSearchAlert = mutation({
  args: { id: v.id("btSearchAlerts") },
  handler: async (ctx, { id }) => {
    const identity = await requireUser(ctx);
    const alert = await ctx.db.get(id);
    if (!alert) return;
    if (alert.clerkId !== identity.subject) throw new ConvexError("Recherche non autorisée.");
    await ctx.db.delete(id);
  },
});

export const createMaterial = mutation({
  args: { ...materialFields, status: v.optional(btMaterialStatus), published: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "create");
    const identity = await requireUser(ctx);
    const title = args.title.trim();
    if (!title) throw new ConvexError("Le titre du matériau est requis.");
    const now = Date.now();
    const { status, published, ...rest } = args;
    assertPublishable(published ?? false, Math.max(0, Number(args.price) || 0));

    const materialId = await ctx.db.insert("btMaterials", {
      ...(normalizeMaterial(rest) as typeof rest),
      title,
      status: status ?? "disponible",
      published: published ?? false,
      publishedAt: published ? now : undefined,
      createdBy: formatUserName(identity),
      createdAt: now,
      updatedAt: now,
    });
    if (args.qrReference) await claimQr(ctx, args.qrReference, materialId);
    await notifySearchAlerts(ctx, materialId);
    return materialId;
  },
});

export const updateMaterial = mutation({
  args: {
    id: v.id("btMaterials"),
    ...materialFields,
    status: btMaterialStatus,
    published: v.optional(v.boolean()),
  },
  handler: async (ctx, { id, ...args }) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "update");
    const existing = await ctx.db.get(id);
    if (!existing) throw new ConvexError("Matériau introuvable.");
    const title = args.title.trim();
    if (!title) throw new ConvexError("Le titre du matériau est requis.");
    const published = args.published ?? existing.published ?? false;
    assertPublishable(published, Math.max(0, Number(args.price) || 0));
    await ctx.db.patch(id, {
      ...(normalizeMaterial(args) as typeof args),
      title,
      published,
      // La date de mise en ligne marque la PREMIÈRE publication : la modifier à
      // chaque enregistrement ferait remonter un vieux matériau en nouveauté.
      publishedAt: published ? existing.publishedAt ?? Date.now() : undefined,
      updatedAt: Date.now(),
    });
    if (args.qrReference && args.qrReference !== existing.qrReference) {
      await claimQr(ctx, args.qrReference, id);
    }
    await notifySearchAlerts(ctx, id);
  },
});

export const setMaterialStatus = mutation({
  args: { id: v.id("btMaterials"), status: btMaterialStatus },
  handler: async (ctx, { id, status }) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "update");
    await ctx.db.patch(id, { status, updatedAt: Date.now() });
    // Un lot publié en brouillon n'entre en boutique qu'ici : c'est donc aussi
    // un moment où une recherche peut trouver preneur.
    await notifySearchAlerts(ctx, id);
  },
});

export const setMaterialPublished = mutation({
  args: { id: v.id("btMaterials"), published: v.boolean() },
  handler: async (ctx, { id, published }) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "update");
    const material = await ctx.db.get(id);
    if (!material) throw new ConvexError("Matériau introuvable.");
    assertPublishable(published, material.price);
    await ctx.db.patch(id, {
      published,
      publishedAt: published ? material.publishedAt ?? Date.now() : undefined,
      updatedAt: Date.now(),
    });
    await notifySearchAlerts(ctx, id);
  },
});

export const removeMaterial = mutation({
  args: { id: v.id("btMaterials") },
  handler: async (ctx, { id }) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "delete");
    const material = await ctx.db.get(id);
    if (!material) return;
    // Garde-fou : un matériau engagé dans une demande ou un transit en cours ne disparaît pas.
    const orders = await ctx.db.query("btOrders").withIndex("by_material", q => q.eq("materialId", id)).collect();
    const active = orders.filter(order => order.status === "en_attente" || order.status === "reservee" || (order.status === "payee" && !order.collectedAt && !order.lostAt && !order.refundedAt));
    if (active.length) throw new ConvexError(`Impossible de supprimer « ${material.title} » : ${active.length > 1 ? `${active.length} demandes en cours le concernent` : "une demande en cours le concerne"} (${active.slice(0, 3).map(order => `#${order.pickupReference ?? order.purchaseReference ?? order.reference}`).join(", ")}). Clôturez-les ou mettez-le hors ligne.`);
    for (const status of ["a_preparer", "en_transit"] as const) {
      const transits = await ctx.db.query("mlRequests").withIndex("by_status", q => q.eq("status", status)).take(1000);
      if (transits.some(row => row.materialId === id)) throw new ConvexError(`Impossible de supprimer « ${material.title} » : un transit Meslogistic est en cours pour ce matériau.`);
    }
    // Le QR code collé sur le matériau redevient libre pour un autre lot.
    const codes = await ctx.db
      .query("btQrCodes")
      .withIndex("by_material", (q) => q.eq("materialId", id))
      .collect();
    for (const code of codes) await ctx.db.patch(code._id, { materialId: undefined });
    await ctx.db.delete(id);
  },
});

/* ─── Boutique publique et kiosque ─────────────────────────────────────────── */

/**
 * Fiche telle qu'elle sort côté public.
 *
 * Les requêtes de la vitrine ne sont pas authentifiées : ce qu'elles renvoient
 * est lisible par n'importe qui, affiché ou non par la page. La liste est donc
 * une liste de ce qu'on EXPOSE, jamais de ce qu'on cache : un champ ajouté
 * plus tard à la table reste privé tant que personne ne l'inscrit ici.
 *
 * Restent en interne tout ce qui sert la traçabilité et le diagnostic —
 * provenance, profil du donateur, référence interne, potentiels, modalités,
 * code déchet, coûts, fiche technique, notes. Ces informations disent d'où
 * vient un lot et par qui il est passé : elles regardent l'équipe, pas
 * l'acheteur.
 */
async function publicMaterial(ctx: QueryCtx, material: Doc<"btMaterials">) {
  const photoUrls = await Promise.all(material.photos.map((id) => ctx.storage.getUrl(id)));
  return {
    _id: material._id,
    title: material.title,
    description: material.description,
    category: material.category,
    family: material.family,
    subcategory: material.subcategory,
    condition: material.condition,
    unit: material.unit,
    quantity: material.quantity,
    price: material.price,
    originalPrice: material.originalPrice,
    packaging: material.packaging,
    lengthCm: material.lengthCm,
    widthCm: material.widthCm,
    heightCm: material.heightCm,
    diameterCm: material.diameterCm,
    dimensionUnit: material.dimensionUnit,
    thicknessMm: material.thicknessMm,
    weightKg: material.weightKg,
    brand: material.brand,
    modelReference: material.modelReference,
    material: material.material,
    materials: material.materials,
    color: material.color,
    standards: material.standards,
    technicalNotes: material.technicalNotes,
    depot: material.depot,
    location: material.location,
    qrReference: material.qrReference,
    status: material.status,
    /** Date d'ouverture à la vente : la boutique en fait ses « bientôt disponible ». */
    availableFrom: material.availableFrom,
    availableUntil: material.availableUntil,
    /** Mise en ligne, pour classer les nouveautés. À défaut, la création. */
    publishedAt: material.publishedAt ?? material.createdAt,
    photoUrls: photoUrls.filter((url): url is string => Boolean(url)),
    /** Miniature de la couverture pour les cartes (repli : la photo). */
    thumbUrl: material.photos[0] ? await thumbnailUrl(ctx, material.photos[0]) : null,
  };
}

/**
 * Catalogue public : ce qui est publié, disponible et chiffré.
 *
 * Aucune authentification — c'est la vitrine. Un matériau réservé ou vendu en
 * disparaît, pour ne pas faire venir quelqu'un devant un lot déjà parti.
 */
export const listPublicMaterials = query({
  args: {
    search: v.optional(v.string()),
    category: v.optional(v.string()),
    family: v.optional(v.string()),
    subcategory: v.optional(v.string()),
    unit: v.optional(btUnit),
    condition: v.optional(btCondition),
    depot: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const published = await ctx.db
      .query("btMaterials")
      .withIndex("by_published", (q) => q.eq("published", true))
      .order("desc")
      .collect();

    const search = args.search?.trim().toLowerCase();
    const filtered = published.filter((material) => {
      if (material.status !== "disponible" || material.price <= 0) return false;
      if (args.category && material.category !== args.category) return false;
      if (args.family && material.family !== args.family) return false;
      if (args.subcategory && material.subcategory !== args.subcategory) return false;
      if (args.unit && material.unit !== args.unit) return false;
      if (args.condition && material.condition !== args.condition) return false;
      if (args.depot && material.depot !== args.depot) return false;
      if (!search) return true;
      return [
        material.title,
        material.description,
        material.category,
        material.family,
        material.subcategory,
        material.brand,
        material.material,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(search);
    });

    return await Promise.all(filtered.map((material) => publicMaterial(ctx, material)));
  },
});

/**
 * Ce qui va avec un matériau, sur un chantier.
 *
 * Un client qui regarde un lot de carrelage a besoin de colle et de joints,
 * pas d'une autre référence de carrelage ; celui qui prend des plaques de
 * plâtre cherche des rails et de l'enduit. La proximité de catalogue
 * (sous-famille, famille, catégorie) ne suffit donc pas : on y ajoute des
 * couples de métier, dans l'ordre où l'artisan les associe.
 */
const BT_COMPLEMENTS: Record<string, string[]> = {
  "Carrelage intérieur": [
    "Peinture, mastic, droguerie",
    "Autres revêtements sol et mur",
    "Plâtre, isolation, plafonds",
    "Salle de bain, WC, sanitaires",
  ],
  "Autres revêtements sol et mur": [
    "Peinture, mastic, droguerie",
    "Bois et panneaux",
    "Carrelage intérieur",
    "Plâtre, isolation, plafonds",
  ],
  "Plâtre, isolation, plafonds": [
    "Quincaillerie générale de bâtiment",
    "Peinture, mastic, droguerie",
    "Bois et panneaux",
    "Électricité, ventilation",
  ],
  "Portes, fenêtres, menuiserie": [
    "Quincaillerie générale de bâtiment",
    "Bois et panneaux",
    "Peinture, mastic, droguerie",
    "Plâtre, isolation, plafonds",
  ],
  "Bois et panneaux": [
    "Quincaillerie générale de bâtiment",
    "Portes, fenêtres, menuiserie",
    "Terrasses et extérieurs",
    "Peinture, mastic, droguerie",
  ],
  Toiture: [
    "Bois et panneaux",
    "Plâtre, isolation, plafonds",
    "Quincaillerie générale de bâtiment",
    "Matériaux, gros oeuvre",
  ],
  "Salle de bain, WC, sanitaires": [
    "Plomberie",
    "Carrelage intérieur",
    "Peinture, mastic, droguerie",
    "Électricité, ventilation",
  ],
  Plomberie: [
    "Salle de bain, WC, sanitaires",
    "Quincaillerie générale de bâtiment",
    "Peinture, mastic, droguerie",
    "Électricité, ventilation",
  ],
  "Électricité, ventilation": [
    "Plâtre, isolation, plafonds",
    "Quincaillerie générale de bâtiment",
    "Matériel de chantier",
    "Salle de bain, WC, sanitaires",
  ],
  "Matériaux, gros oeuvre": [
    "Matériel de chantier",
    "Bois et panneaux",
    "Terrasses et extérieurs",
    "Toiture",
  ],
  "Terrasses et extérieurs": [
    "Bois et panneaux",
    "Matériaux, gros oeuvre",
    "Carrelage intérieur",
    "Quincaillerie générale de bâtiment",
  ],
  "Quincaillerie générale de bâtiment": [
    "Bois et panneaux",
    "Portes, fenêtres, menuiserie",
    "Plâtre, isolation, plafonds",
    "Toiture",
  ],
  "Peinture, mastic, droguerie": [
    "Plâtre, isolation, plafonds",
    "Autres revêtements sol et mur",
    "Carrelage intérieur",
    "Matériel de chantier",
  ],
  "Matériel de chantier": [
    "Équipement de protection, sécurité",
    "Matériaux, gros oeuvre",
    "Peinture, mastic, droguerie",
    "Bois et panneaux",
  ],
  "Équipement de protection, sécurité": [
    "Matériel de chantier",
    "Toiture",
    "Matériaux, gros oeuvre",
    "Peinture, mastic, droguerie",
  ],
};

/** Mots du titre qui ne disent rien de ce qu'est le produit. */
const TITLE_STOPWORDS = new Set([
  "de", "du", "des", "le", "la", "les", "un", "une", "et", "en", "au", "aux",
  "pour", "avec", "sur", "par", "lot", "palette", "sac", "mm", "cm", "ml",
]);

function titleTokens(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 2 && !TITLE_STOPWORDS.has(token)),
  );
}

/**
 * Note d'affinité entre deux matériaux. Le classement compte plus que la
 * valeur : ce qui importe est qu'une sous-famille identique passe devant une
 * catégorie complémentaire, elle-même devant un simple voisin de rayon.
 */
function affinityScore(
  base: Doc<"btMaterials">,
  other: Doc<"btMaterials">,
  baseTokens: Set<string>,
): number {
  let score = 0;
  if (base.subcategory && other.subcategory === base.subcategory) score += 6;
  else if (base.family && other.family === base.family) score += 4;
  else if (other.category === base.category) score += 3;

  const complements = BT_COMPLEMENTS[base.category] ?? [];
  const rank = complements.indexOf(other.category);
  // Les premiers de la liste sont les associations les plus évidentes.
  if (rank >= 0) score += 3.5 - rank * 0.5;

  const baseMaterials = new Set(
    [base.material, ...(base.materials ?? [])].filter(Boolean) as string[],
  );
  const otherMaterials = [other.material, ...(other.materials ?? [])].filter(Boolean) as string[];
  if (otherMaterials.some((value) => baseMaterials.has(value))) score += 1.5;

  if (base.brand && other.brand === base.brand) score += 1;
  if (base.depot && other.depot === base.depot) score += 1;
  if (base.condition === other.condition) score += 0.25;

  let common = 0;
  for (const token of titleTokens(other.title)) if (baseTokens.has(token)) common += 1;
  score += Math.min(common, 3) * 0.5;

  return score;
}

/**
 * Suggestions de la fiche produit : ce qui va avec, puis le reste du stock.
 *
 * Les deux listes sont calculées ensemble pour ne lire le catalogue qu'une
 * fois, et « le reste » exclut ce qui est déjà proposé au-dessus — sinon la
 * page afficherait deux fois les mêmes lots.
 */
export const relatedMaterials = query({
  args: {
    id: v.id("btMaterials"),
    relatedLimit: v.optional(v.number()),
    othersLimit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const base = await ctx.db.get(args.id);
    if (!base) return { related: [], others: [], remaining: 0 };

    const relatedLimit = Math.min(Math.max(args.relatedLimit ?? 12, 1), 24);
    const othersLimit = Math.min(Math.max(args.othersLimit ?? 12, 1), 24);

    const published = await ctx.db
      .query("btMaterials")
      .withIndex("by_published", (q) => q.eq("published", true))
      .order("desc")
      .collect();
    const candidates = published.filter(
      (material) =>
        material._id !== base._id && material.status === "disponible" && material.price > 0,
    );

    const baseTokens = titleTokens(base.title);
    const scored = candidates
      .map((material) => ({ material, score: affinityScore(base, material, baseTokens) }))
      // En dessous de deux points il ne reste que des coïncidences (même dépôt,
      // même état) : mieux vaut une section courte qu'une suggestion absurde.
      .filter((entry) => entry.score >= 2)
      .sort(
        (a, b) =>
          b.score - a.score ||
          (b.material.publishedAt ?? b.material.createdAt) -
            (a.material.publishedAt ?? a.material.createdAt),
      );

    const related = scored.slice(0, relatedLimit).map((entry) => entry.material);
    const relatedIds = new Set(related.map((material) => String(material._id)));
    const rest = candidates.filter((material) => !relatedIds.has(String(material._id)));

    return {
      related: await Promise.all(related.map((material) => publicMaterial(ctx, material))),
      others: await Promise.all(
        rest.slice(0, othersLimit).map((material) => publicMaterial(ctx, material)),
      ),
      /** Ce que « voir plus » ne montrera pas : renvoie alors au catalogue. */
      remaining: Math.max(0, rest.length - othersLimit),
    };
  },
});

export const getPublicMaterial = query({
  args: { id: v.id("btMaterials") },
  handler: async (ctx, { id }) => {
    const material = await ctx.db.get(id);
    if (!material || !material.published || material.price <= 0) return null;
    return await publicMaterial(ctx, material);
  },
});

/** Filtres de la boutique, calculés sur le catalogue réellement en ligne. */
export const shopFacets = query({
  args: {},
  handler: async (ctx) => {
    const published = await ctx.db
      .query("btMaterials")
      .withIndex("by_published", (q) => q.eq("published", true))
      .collect();
    const available = published.filter((material) => material.status === "disponible");
    const unique = (values: Array<string | undefined>) =>
      [...new Set(values.filter((value): value is string => Boolean(value)))].sort((a, b) =>
        a.localeCompare(b, "fr"),
      );
    return {
      categories: unique(available.map((material) => material.category)),
      depots: unique(available.map((material) => material.depot)),
      units: unique(available.map((material) => material.unit)),
      total: available.length,
    };
  },
});

/* ─── Ventes ───────────────────────────────────────────────────────────────
 *
 * Deux chemins, un seul compte Stripe (celui de la Recyclerie pour l'instant) :
 * en boutique, le client paie en ligne par Stripe Checkout ; au dépôt, il scanne
 * le QR code de l'étiquette et l'équipe encaisse au terminal.
 *
 * Le montant n'est jamais calculé par le navigateur : il est recalculé ici, à
 * partir du prix du catalogue et de la quantité demandée.
 */

const customerValidator = v.object({
  firstName: v.string(),
  lastName: v.string(),
  email: v.string(),
  phone: v.optional(v.string()),
  company: v.optional(v.string()),
});

const pickupLocationValidator = v.union(
  v.literal("usine_agile"),
  v.literal("comptoir_c"),
  v.literal("recyclerie_pays_de_bray"),
  v.literal("esspace_150"),
);

const pickupLocations = {
  // Ancien identifiant conservé pour les commandes historiques.
  usine_agile: { name: "Recyclerie du Pays de Bray", address: "4 Rue de la Prairie, 60650 Lachapelle-aux-Pots" },
  comptoir_c: { name: "Comptoir C", address: "13 Av. Pierre Bérégovoy, 60000 Beauvais" },
  recyclerie_pays_de_bray: {
    name: "Recyclerie du Pays de Bray",
    address: "4 Rue de la Prairie, 60650 Lachapelle-aux-Pots",
  },
  esspace_150: { name: "Esspace 150 / Recyclerie de Gournay", address: "150 Rte de Paris, 76220 Gournay-en-Bray" },
} as const;

/** Forfait de transfert inter-site : offert jusqu'au 01/01/2027, puis 9,90 €. */
const FREE_TRANSFER_UNTIL = Date.parse("2027-01-01T00:00:00+01:00");
function transferFeeCents() {
  return Date.now() < FREE_TRANSFER_UNTIL ? 0 : 990;
}

/** Délai laissé au client pour payer en ligne (Stripe impose 30 min minimum). */
const CHECKOUT_TTL_SECONDS = 31 * 60;

/** Accepte les anciens libellés saisis librement, tout en comparant les lieux canoniques. */
function storageLocationId(depot?: string): keyof typeof pickupLocations | undefined {
  const value = depot?.trim().toLocaleLowerCase("fr-FR") ?? "";
  if (!value) return undefined;
  if (value.includes("comptoir")) return "comptoir_c";
  // Usine Agile et Déchet'Lab : stockage interne rattaché au site de Lachapelle-aux-Pots pour la vente et les transferts.
  if (value.includes("solidarium") || value.includes("usine") || value.includes("pays de bray") || value.includes("lachapelle") || value.includes("dechet") || value.includes("déchet")) return "recyclerie_pays_de_bray";
  if (value.includes("esspace") || value.includes("gournay")) return "esspace_150";
  return undefined;
}

/** Lieux de stockage internes (CRM seulement, jamais lieux de retrait en boutique). */
const INTERNAL_STORAGE_SITES = { usine_agile: "Usine Agile", dechet_lab: "Déchet'Lab" } as const;
/** Lieu de stockage tel que le CRM le classe (emplacements, filtres) : les sites internes gardent leur propre lieu. */
function storageSiteId(depot?: string): string | undefined {
  const value = depot?.trim().toLocaleLowerCase("fr-FR") ?? "";
  if (value.includes("usine agile")) return "usine_agile";
  if (value.includes("dechet") || value.includes("déchet")) return "dechet_lab";
  return storageLocationId(depot);
}
function storageSiteName(id: string) {
  return id in INTERNAL_STORAGE_SITES ? INTERNAL_STORAGE_SITES[id as keyof typeof INTERNAL_STORAGE_SITES] : pickupLocations[id as keyof typeof pickupLocations].name;
}

async function nextOrderReference(ctx: { db: { query: (t: "btOrders") => any } }) {
  const all = await ctx.db.query("btOrders").collect();
  return `BT${String(all.length + 1).padStart(5, "0")}`;
}

/**
 * Adresse de facturation du compte client (espace client) : obligatoire pour
 * commander, quel que soit le type de client. Elle figure sur nos factures.
 */
export async function billingAddressOf(ctx: QueryCtx | MutationCtx, userId: string) {
  const profile = await ctx.db.query("btDonorProfiles").withIndex("by_clerkId", q => q.eq("clerkId", userId)).unique();
  const address = profile?.address?.trim(), postalCode = profile?.postalCode?.trim(), city = profile?.city?.trim();
  return address && postalCode && city ? { address, postalCode, city } : null;
}
async function requireBillingAddress(ctx: QueryCtx | MutationCtx, userId: string) {
  const billing = await billingAddressOf(ctx, userId);
  if (!billing) throw new ConvexError("Renseignez votre adresse de facturation (adresse, code postal, ville) dans votre espace client avant de commander.");
  return billing;
}

/** Fige prix et quantité d'une commande, payée en ligne ou réservée. */
async function insertOrder(
  ctx: MutationCtx,
  args: {
    materialId: Id<"btMaterials">;
    quantity: number;
    customer: Doc<"btOrders">["customer"];
    channel: Doc<"btOrders">["channel"];
    pickupLocation?: Doc<"btOrders">["pickupLocation"];
    pickupFeeCents?: number;
    paymentMethod?: Doc<"btOrders">["paymentMethod"];
    purchaseReference?: string;
    pickupReference?: string;
    userId?: string;
    /** Panier d'où vient la commande : sa quantité bloquée sert la commande. */
    holderKey?: string;
  },
  status: "en_attente" | "reservee",
) {
  if (args.userId) await requireBillingAddress(ctx, args.userId);
  const material = await ctx.db.get(args.materialId);
  if (!material) throw new ConvexError("Matériau introuvable.");
  if (material.status !== "disponible") {
    throw new ConvexError(`« ${material.title} » n'est plus disponible.`);
  }
  if (material.price <= 0) throw new ConvexError("Ce matériau n'a pas de prix.");
  const quantity = Math.max(0, Number(args.quantity) || 0);
  if (quantity <= 0) throw new ConvexError("Indiquez une quantité.");
  // Le panier a déjà retiré sa quantité du stock : elle sert d'abord la commande.
  const fromHold = await consumeHold(ctx, args.holderKey, args.materialId);
  const available = material.quantity + fromHold;
  if (quantity > available) {
    throw new ConvexError(
      `Stock insuffisant pour « ${material.title} » : ${Math.round(available * 100) / 100} ${material.unit} disponible.`,
    );
  }
  // Panier rendu au-delà de la quantité commandée, le reste décompté du stock.
  await ctx.db.patch(material._id, { quantity: Math.round((available - quantity) * 1000) / 1000, updatedAt: Date.now() });

  const pickupFeeCents = Math.max(0, Math.round(args.pickupFeeCents ?? 0));
  const amountCents = Math.round(material.price * quantity * 100) + pickupFeeCents;
  if (amountCents <= 0) throw new ConvexError("Le montant doit être supérieur à 0 €.");

  const reference = await nextOrderReference(ctx);
  const orderId = await ctx.db.insert("btOrders", {
    reference,
    purchaseReference: args.purchaseReference,
    pickupReference: args.pickupReference,
    paymentMethod: args.paymentMethod,
    materialId: args.materialId,
    materialTitle: material.title,
    logisticsSourceDepot: material.depot,
    quantity,
    unit: material.unit,
    unitPrice: material.price,
    amountCents,
    pickupFeeCents: pickupFeeCents || undefined,
    customer: { ...args.customer, email: args.customer.email.trim().toLowerCase() },
    pickupLocation: args.pickupLocation,
    channel: args.channel,
    status,
    userId: args.userId,
    stockDeducted: true,
    createdAt: Date.now(),
  });
  // Aucun transit automatique : l'équipe Bâtire crée la demande d'enlèvement
  // (avec son échéance) depuis la fiche de la demande.
  return { orderId, reference, amountCents, pickupFeeCents, title: material.title, unit: material.unit };
}

/**
 * Nouvelle demande : l'équipe Bâtire (mobilierpro@, materiosol@) reçoit le
 * détail. Une seule fois par demande (`teamNotifiedAt`).
 */
async function notifyTeamOfOrders(ctx: MutationCtx, orderIds: Id<"btOrders">[], kind: string) {
  const orders = (await Promise.all(orderIds.map(id => ctx.db.get(id)))).filter((order): order is Doc<"btOrders"> => Boolean(order) && !order!.teamNotifiedAt);
  if (!orders.length) return;
  const now = Date.now();
  for (const order of orders) await ctx.db.patch(order._id, { teamNotifiedAt: now });
  const first = orders[0]!;
  const fee = orders.reduce((sum, order) => sum + (order.pickupFeeCents ?? 0), 0);
  const location = first.pickupLocation ? pickupLocations[first.pickupLocation] : undefined;
  await ctx.scheduler.runAfter(0, internal.batireEmails.sendTeamNewRequest, {
    kind,
    reference: first.purchaseReference ?? first.reference,
    customer: { name: `${first.customer.firstName} ${first.customer.lastName}`.trim(), email: first.customer.email, phone: first.customer.phone, company: first.customer.company },
    lines: orders.map(order => ({ title: order.materialTitle, quantity: order.quantity, unit: order.unit, amountCents: order.amountCents - (order.pickupFeeCents ?? 0) })),
    totalCents: orders.reduce((sum, order) => sum + order.amountCents, 0),
    payment: PAYMENT_LABELS[first.paymentMethod ?? "card"],
    fulfillment: location ? `Retrait : ${location.name}${fee ? " (avec transfert)" : ""}` : undefined,
    crmPath: "/crm/demandes",
  });
}

/**
 * Paiement en ligne non abouti : la session Stripe est expirée (plus aucun
 * paiement possible), les commandes en attente sont annulées et leur stock
 * rendu — ou remis dans le panier du client s'il revient sur le site.
 * Un paiement passé entre-temps est au contraire confirmé.
 */
async function settleCheckout(ctx: ActionCtx, provider: "recycapp" | "bennespro", sessionId: string, holderKey?: string) {
  const key = stripeKeyForProvider(provider);
  type Session = { status?: string; payment_status?: string; payment_intent?: string | null };
  let session = await stripeRequest<Session>(`checkout/sessions/${sessionId}`, key);
  if (session.status === "open") {
    try { session = await stripeRequest<Session>(`checkout/sessions/${sessionId}/expire`, key, {}); }
    catch { session = await stripeRequest<Session>(`checkout/sessions/${sessionId}`, key); }
  }
  const orders: Doc<"btOrders">[] = await ctx.runQuery(internal.batire.ordersByStripeSession, { stripeSessionId: sessionId });
  if (session.payment_status === "paid") {
    for (const order of orders) await ctx.runMutation(internal.batire.markOrderPaid, { orderId: order._id, stripePaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : undefined });
    return { paid: true };
  }
  if (session.status !== "expired") return { paid: false };
  await ctx.runMutation(internal.batire.cancelPendingOrders, { sessionId, holderKey });
  return { paid: false };
}

export const expirePendingCheckout = internalAction({
  args: { provider: v.union(v.literal("recycapp"), v.literal("bennespro")), sessionId: v.string() },
  handler: async (ctx, { provider, sessionId }) => { await settleCheckout(ctx, provider, sessionId); },
});

/** Retour « Annuler » depuis Stripe : la commande est abandonnée, les articles reviennent dans le panier. */
export const abandonCheckout = action({
  args: { provider: v.union(v.literal("recycapp"), v.literal("bennespro")), sessionId: v.string(), holderKey: v.optional(v.string()) },
  handler: async (ctx, { provider, sessionId, holderKey }): Promise<{ paid: boolean }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("Connectez-vous.");
    const orders: Doc<"btOrders">[] = await ctx.runQuery(internal.batire.ordersByStripeSession, { stripeSessionId: sessionId });
    if (!orders.length || orders.some(order => order.userId !== identity.subject)) throw new ConvexError("Commande introuvable.");
    return await settleCheckout(ctx, provider, sessionId, holderKey);
  },
});

export const cancelPendingOrders = internalMutation({
  args: { sessionId: v.string(), holderKey: v.optional(v.string()) },
  handler: async (ctx, { sessionId, holderKey }) => {
    const now = Date.now();
    const orders = await ctx.db.query("btOrders").withIndex("by_stripeSession", q => q.eq("stripeSessionId", sessionId)).collect();
    let rehold = false;
    for (const order of orders) {
      if (order.status !== "en_attente") continue;
      await ctx.db.patch(order._id, { status: "annulee", stockDeducted: false });
      if (!order.stockDeducted) continue;
      if (holderKey && /^[A-Za-z0-9_-]{16,80}$/.test(holderKey)) {
        // Le client revient sur son panier : la quantité y reste bloquée.
        const hold = await ctx.db.query("btCartHolds").withIndex("by_holder_material", q => q.eq("holderKey", holderKey).eq("materialId", order.materialId)).unique();
        if (hold) await ctx.db.patch(hold._id, { quantity: hold.quantity + order.quantity, expiresAt: now + CART_HOLD_MS });
        else await ctx.db.insert("btCartHolds", { holderKey, materialId: order.materialId, quantity: order.quantity, expiresAt: now + CART_HOLD_MS, createdAt: now });
        rehold = true;
      } else {
        const material = await ctx.db.get(order.materialId);
        if (material) await ctx.db.patch(material._id, { quantity: material.quantity + order.quantity, status: material.status === "vendu" ? "disponible" : material.status, updatedAt: now });
      }
    }
    if (rehold && holderKey) await ctx.scheduler.runAt(now + CART_HOLD_MS + 1_000, internal.batireCart.expireCart, { holderKey });
  },
});

/** Commande en attente de paiement : c'est elle qui fige prix et quantité. */
export const createOrder = internalMutation({
  args: {
    materialId: v.id("btMaterials"),
    quantity: v.number(),
    customer: customerValidator,
    channel: v.union(v.literal("boutique"), v.literal("terminal")),
    pickupLocation: v.optional(pickupLocationValidator),
    pickupFeeCents: v.optional(v.number()),
    userId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { orderId, amountCents, pickupFeeCents, title, unit } = await insertOrder(ctx, args, "en_attente");
    return { orderId, amountCents, pickupFeeCents, title, unit };
  },
});

/**
 * Réservation depuis la boutique : le client choisit son lieu de retrait et
 * règle sur place. Le stock n'est pas décompté ici — il l'est à l'encaissement.
 */
export const reserveMaterial = mutation({
  args: {
    materialId: v.id("btMaterials"),
    quantity: v.number(),
    customer: customerValidator,
    pickupLocation: pickupLocationValidator,
  },
  handler: async (ctx, args): Promise<{ reference: string }> => {
    const identity = await requireUser(ctx);
    const material = await ctx.db.get(args.materialId);
    const source = storageLocationId(material?.depot);
    if (!source) throw new ConvexError("Le dépôt de stockage doit être confirmé par l’équipe.");
    const email = args.customer.email.trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) throw new ConvexError("Adresse email invalide.");
    if (!args.customer.firstName.trim() || !args.customer.lastName.trim()) {
      throw new ConvexError("Indiquez votre prénom et votre nom.");
    }
    const order = await insertOrder(
      ctx,
      {
        materialId: args.materialId,
        quantity: args.quantity,
        customer: { ...args.customer, email },
        channel: "boutique",
        pickupLocation: args.pickupLocation,
        userId: identity.subject,
        paymentMethod: "cash",
        pickupFeeCents: source !== args.pickupLocation ? transferFeeCents() : 0,
      },
      "reservee",
    );
    const { reference } = order;
    await notifyTeamOfOrders(ctx, [order.orderId], "Réservation (espèces au retrait)");
    await ctx.scheduler.runAfter(0, internal.batireEmails.sendReservationConfirmation, {
      to: email,
      firstName: args.customer.firstName,
      reference,
      title: order.title,
      quantity: args.quantity,
      unit: order.unit,
      amountCents: order.amountCents,
      pickupLocation: pickupLocations[args.pickupLocation],
    });
    return { reference };
  },
});

export const attachStripeSession = internalMutation({
  args: { orderId: v.id("btOrders"), stripeSessionId: v.string() },
  handler: async (ctx, { orderId, stripeSessionId }) => {
    await ctx.db.patch(orderId, { stripeSessionId });
  },
});

/**
 * Encaissement d'une commande : la vente est enregistrée et le stock diminue.
 *
 * Idempotent — Stripe peut rejouer un retour, et le client peut recharger la
 * page de confirmation : une commande déjà payée ne décrémente pas deux fois.
 */
export const markOrderPaid = internalMutation({
  args: { orderId: v.id("btOrders"), stripePaymentIntentId: v.optional(v.string()) },
  handler: async (ctx, { orderId, stripePaymentIntentId }) => {
    const order = await ctx.db.get(orderId);
    if (!order) throw new ConvexError("Commande introuvable.");
    if (order.status === "payee") return { alreadyPaid: true };
    const paidOnline = order.status === "en_attente" && (order.paymentMethod ?? "card") === "card";

    await ctx.db.patch(orderId, {
      status: "payee",
      stripePaymentIntentId,
      paidAt: Date.now(),
    });
    // Commande réglée : notre facture (HT / TTC) est émise d'office (étape « Payé »).
    // Une erreur de facturation ne doit jamais bloquer l'encaissement : la facture reste générable à la main.
    try { await ensureOrderInvoice(ctx, orderId); } catch (error) { console.error("Facture automatique impossible", orderId, error); }
    // En parallèle, Stripe garde sa propre facture (comptabilité Stripe), sans l'envoyer au client.
    await ctx.scheduler.runAfter(0, internal.batireStripeInvoices.issueOrderInvoice, { orderId });

    const material = await ctx.db.get(order.materialId);
    // Le reçu part de la mutation qui encaisse : c'est le seul endroit par
    // lequel passent le paiement en ligne comme l'encaissement au terminal.
    await ctx.scheduler.runAfter(0, internal.batireEmails.sendOrderReceipt, {
      to: order.customer.email,
      firstName: order.customer.firstName,
      reference: order.purchaseReference ?? order.reference,
      title: order.materialTitle,
      quantity: order.quantity,
      unit: order.unit,
      amountCents: order.amountCents,
      depot: material?.depot,
      pickupLocation: order.pickupLocation
        ? pickupLocations[order.pickupLocation]
        : undefined,
    });
    if (material && !order.stockDeducted) {
      const remaining = Math.max(0, material.quantity - order.quantity);
      await ctx.db.patch(order.materialId, {
        quantity: remaining,
        // Plus de stock : le matériau sort de la boutique de lui-même, sinon
        // il continuerait d'attirer des acheteurs vers un lot déjà parti.
        status: remaining === 0 ? "vendu" : material.status,
        updatedAt: Date.now(),
      });
    } else if (material && material.quantity <= 0 && material.status === "disponible") {
      // Stock décompté au panier : le lot n'est « vendu » que si aucun panier ne le bloque encore.
      const held = await ctx.db.query("btCartHolds").withIndex("by_material", q => q.eq("materialId", material._id)).first();
      if (!held) await ctx.db.patch(material._id, { status: "vendu", updatedAt: Date.now() });
    }
    // Paiement en ligne (ou code promo) : l'équipe est prévenue une fois par commande.
    if (paidOnline) {
      const group = order.purchaseReference
        ? await ctx.db.query("btOrders").withIndex("by_purchaseReference", q => q.eq("purchaseReference", order.purchaseReference)).collect()
        : [order];
      if (group.every(row => row._id === orderId || row.status === "payee" || row.status === "annulee")) {
        const paidIds = group.filter(row => row.status !== "annulee").map(row => row._id);
        await notifyTeamOfOrders(ctx, paidIds, "Paiement par carte (encaissé)");
        // Notre facture (HT / TTC) part d'office au client, PDF joint.
        await ctx.scheduler.runAfter(0, internal.batireInvoiceMail.emailOrderInvoices, { orderIds: paidIds });
      }
    }
    return { alreadyPaid: false };
  },
});

export const orderById = internalQuery({
  args: { orderId: v.id("btOrders") },
  handler: async (ctx, { orderId }) => await ctx.db.get(orderId),
});

/** Ouvre le paiement en ligne d'un matériau (boutique). */
export const startCheckout = action({
  args: {
    materialId: v.id("btMaterials"),
    quantity: v.number(),
    customer: customerValidator,
    // Optionnel temporairement pour les pages déjà ouvertes avant la mise à
    // jour du checkout ; la nouvelle interface l'impose avant le paiement.
    pickupLocation: v.optional(pickupLocationValidator),
    returnUrl: v.string(),
  },
  handler: async (ctx, args): Promise<{ checkoutUrl: string; orderId: Id<"btOrders"> }> => {
    const material = await ctx.runQuery(internal.batire.materialForCheckout, {
      materialId: args.materialId,
    });
    if (!material) throw new ConvexError("Matériau introuvable.");
    const secretKey = stripeKeyForCategory(material.category);
    const email = args.customer.email.trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) throw new ConvexError("Adresse email invalide.");
    if (!args.customer.firstName.trim() || !args.customer.lastName.trim()) {
      throw new ConvexError("Indiquez votre prénom et votre nom.");
    }

    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("Connectez-vous pour finaliser votre commande.");
    const stripeCustomer = await checkoutCustomer(ctx, secretKey, identity.subject, { ...args.customer, email });
    const order: {
      orderId: Id<"btOrders">;
      amountCents: number;
      title: string;
      unit: string;
    } = await ctx.runMutation(internal.batire.createOrder, {
      materialId: args.materialId,
      quantity: args.quantity,
      customer: { ...args.customer, email },
      channel: "boutique",
      pickupLocation: args.pickupLocation,
      userId: identity.subject,
    });

    const returnUrl = new URL(args.returnUrl);
    returnUrl.searchParams.set("order_id", order.orderId);
    const vatRate = await vatTaxRate(secretKey);
    const session = await stripeRequest<{ id: string; url: string }>(
      "checkout/sessions",
      secretKey,
      {
        ...(vatRate ? { "line_items[0][tax_rates][0]": vatRate } : {}),
        mode: "payment",
        // Carte uniquement : pas de Stripe Link, qui reproposait sur l'appareil de caisse la carte d'un client précédent.
        "payment_method_types[0]": "card",
        success_url: `${returnUrl.toString()}&status=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${returnUrl.toString()}&status=cancelled`,
        locale: "fr",
        customer: stripeCustomer,
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": "eur",
        "line_items[0][price_data][unit_amount]": String(order.amountCents),
        "line_items[0][price_data][product_data][name]": order.title,
        "line_items[0][price_data][product_data][description]": `${args.quantity} ${order.unit}`,
        "metadata[orderId]": order.orderId,
        "metadata[source]": "batire-boutique",
        "payment_intent_data[metadata][orderId]": order.orderId,
        "payment_intent_data[metadata][source]": "batire-boutique",
        "invoice_creation[enabled]": "true",
        "invoice_creation[invoice_data][metadata][orderId]": order.orderId,
        "invoice_creation[invoice_data][metadata][source]": "batire-boutique",
        expires_at: String(Math.floor(Date.now() / 1000) + CHECKOUT_TTL_SECONDS),
      },
    );

    await ctx.runMutation(internal.batire.attachStripeSession, {
      orderId: order.orderId,
      stripeSessionId: session.id,
    });
    await ctx.scheduler.runAfter((CHECKOUT_TTL_SECONDS + 120) * 1000, internal.batire.expirePendingCheckout, { provider: stripeProviderForCategory(material.category), sessionId: session.id });
    return { checkoutUrl: session.url, orderId: order.orderId };
  },
});

/** Confirme la commande au retour de Stripe, statut relu chez eux. */
export const confirmCheckout = action({
  args: { orderId: v.id("btOrders"), sessionId: v.string() },
  handler: async (ctx, args): Promise<{ reference: string }> => {
    const order = await ctx.runQuery(internal.batire.orderById, { orderId: args.orderId });
    if (!order) throw new ConvexError("Commande introuvable.");
    const material = await ctx.runQuery(internal.batire.materialForCheckout, {
      materialId: order.materialId,
    });
    if (!material) throw new ConvexError("Matériau introuvable.");
    const secretKey = stripeKeyForCategory(material.category);
    const session = await stripeRequest<{
      payment_status?: string;
      payment_intent?: string;
      metadata?: { orderId?: string };
    }>(`checkout/sessions/${args.sessionId}`, secretKey);

    if (session.metadata?.orderId !== args.orderId) {
      throw new ConvexError("Ce paiement ne correspond pas à la commande.");
    }
    if (session.payment_status !== "paid") {
      throw new ConvexError("Paiement non confirmé par Stripe.");
    }

    await ctx.runMutation(internal.batire.markOrderPaid, {
      orderId: args.orderId,
      stripePaymentIntentId:
        typeof session.payment_intent === "string" ? session.payment_intent : undefined,
    });
    const paidOrder = await ctx.runQuery(internal.batire.orderById, { orderId: args.orderId });
    return { reference: paidOrder?.reference ?? "" };
  },
});

/** Matériau privé, utilisé pour figer puis aiguiller le paiement. */
export const materialForCheckout = internalQuery({
  args: { materialId: v.id("btMaterials") },
  handler: async (ctx, { materialId }) => await ctx.db.get(materialId),
});

/**
 * Un panier ne peut contenir qu'un seul vendeur : les deux comptes Stripe
 * encaissent séparément, ce qui évite un parcours de paiement ambigu.
 */
export const createCartOrders = internalMutation({
  args: {
    items: v.array(v.object({ materialId: v.id("btMaterials"), quantity: v.number(), pickupLocation: pickupLocationValidator })),
    customer: customerValidator, userId: v.string(), promoCode: v.optional(v.string()), holderKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!args.items.length || args.items.length > 50) throw new ConvexError("Le panier doit contenir de 1 à 50 matériaux.");
    if (new Set(args.items.map(i => i.materialId)).size !== args.items.length) throw new ConvexError("Un matériau apparaît plusieurs fois.");
    const purchaseReference = await nextOrderReference(ctx);
    let feeCharged = false;
    const orders = [];
    for (const [index, item] of args.items.entries()) {
      const material = await ctx.db.get(item.materialId);
      if (!material || !Number.isFinite(item.quantity) || item.quantity <= 0) throw new ConvexError("Matériau ou quantité invalide.");
      const source = storageLocationId(material.depot);
      if (!source) throw new ConvexError(`Le dépôt de stockage de « ${material.title} » doit être confirmé par l’équipe avant le paiement.`);
      const fee: number = source !== item.pickupLocation && !feeCharged ? transferFeeCents() : 0;
      const suffix = index < 26 ? String.fromCharCode(65 + index) : `A${String.fromCharCode(65 + index - 26)}`;
      const order = await insertOrder(ctx, { ...item, customer: args.customer, userId: args.userId, channel: "boutique", pickupFeeCents: fee, purchaseReference, pickupReference: `${purchaseReference}-${suffix}`, holderKey: args.holderKey }, "en_attente");
      feeCharged ||= fee > 0;
      orders.push({ ...order, quantity: item.quantity });
    }
    if (args.promoCode) {
      const discounts = await applyPromoCode(ctx, args.promoCode, orders, purchaseReference);
      for (const order of orders) order.amountCents -= discounts.get(order.orderId) ?? 0;
    }
    return orders;
  },
});

export const startCartCheckout = action({
  args: {
    items: v.array(v.object({ materialId: v.id("btMaterials"), quantity: v.number(), pickupLocation: v.optional(pickupLocationValidator) })),
    customer: customerValidator,
    pickupLocation: v.optional(pickupLocationValidator),
    returnUrl: v.string(),
    promoCode: v.optional(v.string()),
    holderKey: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ checkouts: Array<{ provider: "recycapp" | "bennespro"; checkoutUrl: string; sessionId: string }>; freeReference?: string }> => {
    if (!args.items.length || args.items.length > 50) throw new ConvexError("Le panier doit contenir de 1 à 50 matériaux.");
    const email = args.customer.email.trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email) || !args.customer.firstName.trim() || !args.customer.lastName.trim()) throw new ConvexError("Indiquez vos coordonnées complètes.");
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("Connectez-vous pour finaliser votre commande.");
    const groups = new Map<"recycapp" | "bennespro", Array<{ materialId: Id<"btMaterials">; quantity: number; category: string; depot?: string; pickupLocation: Doc<"btOrders">["pickupLocation"] }>>();
    for (const item of args.items) {
      const material = await ctx.runQuery(internal.batire.materialForCheckout, { materialId: item.materialId });
      if (!material) throw new ConvexError("Un matériau du panier n'existe plus.");
      const pickupLocation = item.pickupLocation ?? args.pickupLocation;
      if (!pickupLocation) throw new ConvexError("Choisissez un lieu de retrait pour chaque matériau.");
      const provider = stripeProviderForCategory(material.category);
      groups.set(provider, [...(groups.get(provider) ?? []), { ...item, pickupLocation, category: material.category, depot: material.depot }]);
    }
    if (groups.size > 1) {
      throw new ConvexError("Votre panier contient des articles de vendeurs différents. Finalisez d'abord le panier en cours, puis créez un second panier pour les autres articles.");
    }
    const checkouts: Array<{ provider: "recycapp" | "bennespro"; checkoutUrl: string; sessionId: string }> = [];
    for (const [provider, items] of groups) {
      const orders: Array<{ orderId: Id<"btOrders">; amountCents: number; pickupFeeCents: number; title: string; unit: string; quantity: number }> = await ctx.runMutation(internal.batire.createCartOrders, {
        items: items.map(item => ({ materialId: item.materialId, quantity: item.quantity, pickupLocation: item.pickupLocation! })), customer: { ...args.customer, email }, userId: identity.subject, promoCode: args.promoCode, holderKey: args.holderKey,
      });
      // Code promo couvrant tout le panier : rien à encaisser, la commande est réglée.
      if (orders.every(order => order.amountCents <= 0)) {
        for (const order of orders) await ctx.runMutation(internal.batire.markOrderPaid, { orderId: order.orderId });
        const reference = await ctx.runQuery(internal.batire.purchaseReferenceOf, { orderId: orders[0]!.orderId });
        return { checkouts: [], freeReference: reference };
      }
      const returnUrl = new URL(args.returnUrl);
      returnUrl.searchParams.set("provider", provider);
      const body: Record<string, string> = { mode: "payment", "payment_method_types[0]": "card", success_url: `${returnUrl.toString()}&session_id={CHECKOUT_SESSION_ID}`, cancel_url: `${returnUrl.toString()}&status=cancelled`, locale: "fr", customer: await checkoutCustomer(ctx, stripeKeyForCategory(items[0]!.category), identity.subject, { ...args.customer, email }), "metadata[source]": "batire-cart", "metadata[orderIds]": orders.map((order) => order.orderId).join(","), "invoice_creation[enabled]": "true", "invoice_creation[invoice_data][metadata][source]": "batire-cart", expires_at: String(Math.floor(Date.now() / 1000) + CHECKOUT_TTL_SECONDS) };
      orders.filter(order => order.amountCents - order.pickupFeeCents > 0).forEach((order, index) => {
        body[`line_items[${index}][quantity]`] = "1";
        body[`line_items[${index}][price_data][currency]`] = "eur";
        body[`line_items[${index}][price_data][unit_amount]`] = String(order.amountCents - order.pickupFeeCents);
        body[`line_items[${index}][price_data][product_data][name]`] = order.title;
        body[`line_items[${index}][price_data][product_data][description]`] = `${order.quantity} ${order.unit}`;
      });
      const pickupFee = orders.find((order) => order.pickupFeeCents > 0)?.pickupFeeCents;
      if (pickupFee) {
        const index = orders.filter(order => order.amountCents - order.pickupFeeCents > 0).length;
        body[`line_items[${index}][quantity]`] = "1";
        body[`line_items[${index}][price_data][currency]`] = "eur";
        body[`line_items[${index}][price_data][unit_amount]`] = String(pickupFee);
        body[`line_items[${index}][price_data][product_data][name]`] = "Transfert vers le lieu de retrait";
      }
      withVat(body, await vatTaxRate(stripeKeyForCategory(items[0]!.category)));
      const session = await stripeRequest<{ id: string; url: string }>("checkout/sessions", stripeKeyForCategory(items[0]!.category), body);
      for (const order of orders) await ctx.runMutation(internal.batire.attachStripeSession, { orderId: order.orderId, stripeSessionId: session.id });
      // Non payé dans le délai : session expirée chez Stripe, commande annulée, stock rendu.
      await ctx.scheduler.runAfter((CHECKOUT_TTL_SECONDS + 120) * 1000, internal.batire.expirePendingCheckout, { provider, sessionId: session.id });
      checkouts.push({ provider, checkoutUrl: session.url, sessionId: session.id });
    }
    return { checkouts };
  },
});

/** Demande de paiement différé : contrôles et création des lignes dans une même transaction. */
export const requestOfflineCart = mutation({
  args: {
    items: v.array(v.object({ materialId: v.id("btMaterials"), quantity: v.number(), pickupLocation: pickupLocationValidator })),
    customer: customerValidator,
    paymentMethod: v.union(v.literal("cash"), v.literal("bank_transfer")),
    promoCode: v.optional(v.string()),
    holderKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await requireUser(ctx);
    const profile = await ctx.db.query("btDonorProfiles").withIndex("by_clerkId", q => q.eq("clerkId", identity.subject)).unique();
    const customerType = profile?.customerType ?? "particulier";
    // Carte et espèces pour tous ; virement réservé aux associations, collectivités et personnes publiques.
    if (args.paymentMethod === "bank_transfer" && customerType !== "collectivite") throw new ConvexError("Le virement est réservé aux associations et collectivités (sauf livraison).");
    const email = args.customer.email.trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email) || !args.customer.firstName.trim() || !args.customer.lastName.trim()) throw new ConvexError("Indiquez vos coordonnées complètes.");
    if (!args.items.length || args.items.length > 50 || new Set(args.items.map(item => item.materialId)).size !== args.items.length) throw new ConvexError("Panier invalide.");
    const reference = await nextOrderReference(ctx);
    let provider: "recycapp" | "bennespro" | undefined;
    let feeCharged = false;
    let amountCents = 0;
    const created: Array<{ orderId: Id<"btOrders">; amountCents: number; pickupFeeCents: number }> = [];
    for (const [index, item] of args.items.entries()) {
      const material = await ctx.db.get(item.materialId);
      if (!material || !Number.isFinite(item.quantity) || item.quantity <= 0) throw new ConvexError("Matériau ou quantité invalide.");
      const itemProvider = stripeProviderForCategory(material.category);
      if (provider && provider !== itemProvider) throw new ConvexError("Votre panier contient des articles de vendeurs différents.");
      provider = itemProvider;
      const source = storageLocationId(material.depot);
      if (!source) throw new ConvexError(`Le dépôt de stockage de « ${material.title} » doit être confirmé par l’équipe.`);
      const fee: number = source !== item.pickupLocation && !feeCharged ? transferFeeCents() : 0;
      const suffix = index < 26 ? String.fromCharCode(65 + index) : `A${String.fromCharCode(65 + index - 26)}`;
      const order = await insertOrder(ctx, { ...item, customer: { ...args.customer, email }, userId: identity.subject, channel: "boutique", pickupFeeCents: fee, purchaseReference: reference, pickupReference: `${reference}-${suffix}`, paymentMethod: args.paymentMethod, holderKey: args.holderKey }, "reservee");
      amountCents += order.amountCents;
      created.push(order);
      feeCharged ||= fee > 0;
    }
    if (args.promoCode) {
      const discounts = await applyPromoCode(ctx, args.promoCode, created, reference);
      for (const discount of discounts.values()) amountCents -= discount;
    }
    await ctx.scheduler.runAfter(0, internal.batireEmails.sendOfflineCartConfirmation, { to: email, reference, paymentMethod: args.paymentMethod, amountCents });
    await notifyTeamOfOrders(ctx, created.map(order => order.orderId), args.paymentMethod === "cash" ? "Réservation · espèces au retrait" : "Réservation · virement bancaire");
    return { reference };
  },
});

/** Confirmation par l'équipe uniquement après réception effective du paiement. */
export const confirmOfflinePayment = mutation({
  args: { orderId: v.id("btOrders"), wholePurchase: v.optional(v.boolean()) },
  handler: async (ctx, { orderId, wholePurchase }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const order = await ctx.db.get(orderId);
    const offlineUnpaid = (row: Doc<"btOrders">) => Boolean(row.paymentMethod) && row.paymentMethod !== "card" && ["reservee", "en_attente"].includes(row.status) && !row.lostAt;
    if (!order || !offlineUnpaid(order)) throw new ConvexError("Paiement différé introuvable ou déjà enregistré.");
    // Toute la commande (même panier) : un seul encaissement, une seule facture.
    const others = wholePurchase ? (await purchaseSiblings(ctx, order)).filter(row => row._id !== order._id && offlineUnpaid(row)) : [];
    for (const row of others) await ctx.runMutation(internal.batire.markOrderPaid, { orderId: row._id });
    await ctx.runMutation(internal.batire.markOrderPaid, { orderId });
  },
});

/** Demandes de la même commande (même panier), la demande elle-même comprise. */
async function purchaseSiblings(ctx: QueryCtx, order: Doc<"btOrders">) {
  if (!order.purchaseReference) return [order];
  return await ctx.db.query("btOrders").withIndex("by_purchaseReference", q => q.eq("purchaseReference", order.purchaseReference)).collect();
}

/**
 * Webhook Stripe (paiement Checkout Bâtire) : la commande est confirmée même
 * si le client ferme l'onglet avant de revenir sur le site. Session relue
 * chez Stripe ; `markOrderPaid` est idempotent (le retour navigateur peut
 * passer avant ou après).
 */
export const confirmSessionFromWebhook = internalAction({
  args: { provider: v.union(v.literal("recycapp"), v.literal("bennespro")), sessionId: v.string() },
  handler: async (ctx, { provider, sessionId }) => {
    const orders: Doc<"btOrders">[] = await ctx.runQuery(internal.batire.ordersByStripeSession, { stripeSessionId: sessionId });
    if (!orders.length) return;
    const session = await stripeRequest<{ payment_status?: string; payment_intent?: string | null }>(`checkout/sessions/${sessionId}`, stripeKeyForProvider(provider));
    if (session.payment_status !== "paid") return;
    for (const order of orders) {
      await ctx.runMutation(internal.batire.markOrderPaid, { orderId: order._id, stripePaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : undefined });
    }
  },
});

export const ordersByStripeSession = internalQuery({
  args: { stripeSessionId: v.string() },
  handler: async (ctx, { stripeSessionId }) => await ctx.db.query("btOrders").withIndex("by_stripeSession", (q) => q.eq("stripeSessionId", stripeSessionId)).collect(),
});

export const confirmCartCheckout = action({
  args: { provider: v.union(v.literal("recycapp"), v.literal("bennespro")), sessionId: v.string() },
  handler: async (ctx, args): Promise<{ materialIds: Id<"btMaterials">[] }> => {
    const orders: Doc<"btOrders">[] = await ctx.runQuery(internal.batire.ordersByStripeSession, { stripeSessionId: args.sessionId });
    if (!orders.length) throw new ConvexError("Commande introuvable.");
    const material = await ctx.runQuery(internal.batire.materialForCheckout, { materialId: orders[0]!.materialId });
    if (!material || stripeProviderForCategory(material.category) !== args.provider) throw new ConvexError("Ce paiement ne correspond pas au compte Stripe attendu.");
    const session = await stripeRequest<{ payment_status?: string; payment_intent?: string }>(`checkout/sessions/${args.sessionId}`, stripeKeyForCategory(material.category));
    if (session.payment_status !== "paid") throw new ConvexError("Paiement non confirmé par Stripe.");
    for (const order of orders) await ctx.runMutation(internal.batire.markOrderPaid, { orderId: order._id, stripePaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : undefined });
    return { materialIds: orders.map((order) => order.materialId) };
  },
});

export const listOrders = query({
  args: {},
  handler: async (ctx) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    return await ctx.db.query("btOrders").order("desc").take(300);
  },
});

/** Commandes et demandes de livraison visibles par le client qui les a créées. */
export const myOrderActivity = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return { orders: [], deliveryRequests: [] };

    const [orders, requests] = await Promise.all([
      ctx.db
        .query("btOrders")
        .withIndex("by_user_createdAt", (q) => q.eq("userId", identity.subject))
        .order("desc")
        .take(100),
      ctx.db
        .query("btRequests")
        .withIndex("by_user_createdAt", (q) => q.eq("userId", identity.subject))
        .order("desc")
        .take(100),
    ]);

    return {
      orders: await Promise.all(orders.map(async order => ({ ...order, fulfillment: await pickupTracking(ctx, order) }))),
      deliveryRequests: requests.filter((request) => request.type === "devis"),
    };
  },
});

/** Tableau de suivi des demandes Bâtire, même colonnes opérationnelles que Recycapp. */
export const listRequests = query({
  args: {},
  handler: async (ctx) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    return await ctx.db.query("btRequests").order("desc").take(300);
  },
});

export const updateRequestOutcome = mutation({
  args: { id: v.id("btRequests"), outcome: v.union(v.literal("nouveau"), v.literal("en_cours"), v.literal("gagnee"), v.literal("perdue")) },
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    await ctx.db.patch(args.id, { outcome: args.outcome, updatedAt: Date.now() });
  },
});

/** Le suivi d'un article ne modifie pas les autres lignes ni le statut global. */
export const updateRequestItemOutcome = mutation({
  args: { id: v.id("btRequests"), index: v.number(), outcome: v.union(v.literal("nouveau"), v.literal("en_cours"), v.literal("gagnee"), v.literal("perdue")) },
  handler: async (ctx, { id, index, outcome }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const request = await ctx.db.get(id);
    if (!request || !Number.isInteger(index) || index < 0 || index >= request.items.length) throw new ConvexError("Article introuvable dans cette demande.");
    await ctx.db.patch(id, { items: request.items.map((item, itemIndex) => itemIndex === index ? { ...item, outcome } : item), updatedAt: Date.now() });
  },
});

/** La livraison est chiffrée par l'équipe : elle ouvre donc une demande, jamais un paiement estimé. */
export const requestHomeDelivery = mutation({
  args: {
    items: v.array(v.object({ materialId: v.id("btMaterials"), quantity: v.number() })),
    customer: customerValidator,
    address: v.string(),
    paymentMethod: v.optional(v.union(v.literal("card"), v.literal("cash"), v.literal("bank_transfer"))),
    holderKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!args.items.length || !args.address.trim()) throw new ConvexError("Indiquez les articles et l'adresse de livraison.");
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("Connectez-vous pour demander une livraison.");
    await requireBillingAddress(ctx, identity.subject);
    // Devis de livraison : rien n'est vendu à ce stade, le stock bloqué par le panier est rendu.
    const holds = args.holderKey ? await ctx.db.query("btCartHolds").withIndex("by_holder", q => q.eq("holderKey", args.holderKey!)).collect() : [];
    for (const hold of holds) await releaseHold(ctx, hold);
    const items = [] as Array<{ materialId: Id<"btMaterials">; title: string; quantity: number; unit: Doc<"btMaterials">["unit"] }>;
    for (const line of args.items) {
      const material = await ctx.db.get(line.materialId);
      if (!material || material.status !== "disponible" || line.quantity <= 0 || line.quantity > material.quantity) throw new ConvexError("Un article demandé n'est plus disponible.");
      items.push({ materialId: material._id, title: material.title, quantity: line.quantity, unit: material.unit });
    }
    const count = await ctx.db.query("btRequests").take(500);
    const reference = `BTD${String(count.length + 1).padStart(5, "0")}`;
    await ctx.db.insert("btRequests", {
      reference,
      type: "devis",
      customer: { ...args.customer, email: args.customer.email.trim().toLowerCase(), phone: args.customer.phone ?? "" },
      items,
      message: `Livraison à domicile demandée : ${args.address.trim()}`,
      paymentMethod: args.paymentMethod,
      outcome: "nouveau",
      userId: identity?.subject,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    // La demande ouvre aussi un fil dans la messagerie : l'équipe y répond (devis, créneau), le client le retrouve dans « Ma messagerie ».
    const now = Date.now();
    const clientName = `${args.customer.firstName} ${args.customer.lastName}`.trim() || (identity.name ?? "Client");
    await ctx.db.insert("btMessages", {
      materialId: items[0]!.materialId,
      materialTitle: items.length > 1 ? `${items[0]!.title} (+${items.length - 1})` : items[0]!.title,
      clientId: identity.subject,
      clientName,
      clientEmail: args.customer.email.trim().toLowerCase(),
      body: `Demande de devis livraison ${reference}\n${items.map(item => `• ${item.quantity} ${item.unit} · ${item.title}`).join("\n")}\nAdresse : ${args.address.trim()}${args.paymentMethod ? `\nPaiement souhaité : ${PAYMENT_LABELS[args.paymentMethod]}` : ""}`,
      fromStaff: false,
      authorName: clientName,
      readByStaff: false,
      readByClient: true,
      createdAt: now,
    });
    await ctx.scheduler.runAfter(0, internal.batireEmails.sendTeamNewRequest, {
      kind: "Demande de devis livraison",
      reference,
      customer: { name: `${args.customer.firstName} ${args.customer.lastName}`.trim(), email: args.customer.email.trim().toLowerCase(), phone: args.customer.phone, company: args.customer.company },
      lines: items.map(item => ({ title: item.title, quantity: item.quantity, unit: item.unit })),
      payment: args.paymentMethod ? PAYMENT_LABELS[args.paymentMethod] : undefined,
      fulfillment: `Livraison à domicile · ${args.address.trim()}`,
      crmPath: "/crm/demandes?vue=livraisons",
    });
    return { reference };
  },
});

/* ─── QR codes ─────────────────────────────────────────────────────────────── */

async function claimQr(
  ctx: { db: any },
  reference: string,
  materialId: Id<"btMaterials">,
) {
  const normalized = reference.trim().toUpperCase();
  const code = await ctx.db
    .query("btQrCodes")
    .withIndex("by_reference", (q: any) => q.eq("reference", normalized))
    .unique();
  if (!code) return;
  if (code.materialId && String(code.materialId) !== String(materialId)) {
    throw new ConvexError(`Le QR code ${normalized} est déjà utilisé par un autre matériau.`);
  }
  await ctx.db.patch(code._id, { materialId });
}

export const listQrCodes = query({
  args: {},
  handler: async (ctx) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "read");
    const codes = await ctx.db.query("btQrCodes").order("desc").collect();
    return await Promise.all(
      codes.map(async (code) => ({
        ...code,
        materialTitle: code.materialId
          ? (await ctx.db.get(code.materialId))?.title ?? null
          : null,
      })),
    );
  },
});

export const generateQrCodes = mutation({
  args: { count: v.number() },
  handler: async (ctx, { count }) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "create");
    const identity = await requireUser(ctx);
    if (!Number.isInteger(count) || count < 1 || count > 200) {
      throw new ConvexError("Générez entre 1 et 200 QR codes à la fois.");
    }
    const existing = await ctx.db.query("btQrCodes").collect();
    let next = existing.length + 1;
    const created: string[] = [];
    for (let index = 0; index < count; index++) {
      // Référence courte et lisible à l'œil : elle est imprimée sous le code.
      const reference = `BT-${String(next++).padStart(5, "0")}`;
      await ctx.db.insert("btQrCodes", {
        reference,
        createdBy: formatUserName(identity),
        createdAt: Date.now(),
      });
      created.push(reference);
    }
    return created;
  },
});

/** Matériau derrière un QR code scanné, pour la vitrine comme pour l'équipe. */
export const materialByQr = query({
  args: { reference: v.string() },
  handler: async (ctx, { reference }) => {
    const code = await ctx.db
      .query("btQrCodes")
      .withIndex("by_reference", (q) => q.eq("reference", reference.trim().toUpperCase()))
      .unique();
    if (!code?.materialId) return null;
    const material = await ctx.db.get(code.materialId);
    if (!material) return null;
    // Page publique : n'importe qui peut scanner l'étiquette collée sur le lot.
    return await publicMaterial(ctx, material);
  },
});

/* ─── Génération de l'annonce par l'IA ─────────────────────────────────────── */

/**
 * Matières proposées : le référentiel d'origine, complété de ce que l'équipe a
 * ajouté. Une seule liste pour tout le monde, triée, sans doublon.
 */
export const materialOptions = query({
  args: {},
  handler: async (ctx) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "read");
    const added = await ctx.db
      .query("btOptions")
      .withIndex("by_kind", (q) => q.eq("kind", "material"))
      .collect();
    const all = new Map<string, string>();
    for (const value of [...BT_MATERIALS, ...added.map((option) => option.value)]) {
      const trimmed = value.trim();
      // Clé insensible à la casse : « inox » saisi à la main ne doit pas
      // doubler « Inox » du référentiel.
      if (trimmed) all.set(trimmed.toLocaleLowerCase("fr-FR"), trimmed);
    }
    return [...all.values()].sort((a, b) => a.localeCompare(b, "fr"));
  },
});

/** Ajoute une matière au référentiel commun. Sans effet si elle existe déjà. */
export const addMaterialOption = mutation({
  args: { value: v.string() },
  handler: async (ctx, { value }) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "update");
    const identity = await requireUser(ctx);
    const trimmed = value.trim();
    if (!trimmed) throw new ConvexError("Indiquez une matière.");
    if (trimmed.length > 60) throw new ConvexError("Matière trop longue (60 caractères).");
    const key = trimmed.toLocaleLowerCase("fr-FR");
    if (BT_MATERIALS.some((known) => known.toLocaleLowerCase("fr-FR") === key)) return trimmed;
    const existing = await ctx.db
      .query("btOptions")
      .withIndex("by_kind", (q) => q.eq("kind", "material"))
      .collect();
    if (existing.some((option) => option.value.toLocaleLowerCase("fr-FR") === key)) return trimmed;
    await ctx.db.insert("btOptions", {
      kind: "material",
      value: trimmed,
      createdBy: formatUserName(identity),
      createdAt: Date.now(),
    });
    return trimmed;
  },
});

export const assertCanAnalyze = internalQuery({
  args: {},
  handler: async (ctx) => {
    const access = await ctx.runQuery(api.permissions.myAccess, {});
    if (!accessAllows(access, PAGE_MATERIAUX, "create")) {
      throw new ConvexError("Accès CRM insuffisant.");
    }
    return null;
  },
});

type MaterialAnalysis = {
  title: string;
  description: string;
  category: string;
  family?: string | null;
  subcategory?: string | null;
  productLabel?: string | null;
  productKeywords?: string[] | null;
  condition: string;
  unit: string;
  quantity?: number | null;
  price?: number | null;
  packaging?: string | null;
  lengthCm?: number | null;
  widthCm?: number | null;
  heightCm?: number | null;
  thicknessMm?: number | null;
  weightKg?: number | null;
  brand?: string | null;
  modelReference?: string | null;
  material?: string | null;
  /** Matières retenues dans le référentiel fermé. */
  materials?: string[] | null;
  color?: string | null;
  standards?: string | null;
  technicalNotes?: string | null;
  aiConfidence?: number | null;
  aiNotes?: string | null;
};


/**
 * Arborescence du catalogue sur trois niveaux : catégorie → famille →
 * sous-famille. Référentiel métier, identique côté application.
 * 15 catégories · 114 familles · 578 sous-familles.
 */
export const BT_TAXONOMY: Record<string, Record<string, string[]>> = {
  "Mobilier de bureau": {
    "Bureaux": ["Bureaux d'angle & arrondis", "Bureaux avec caisson intégré", "Bureaux droits", "Accessoires & pièces (dessus)"],
    "Rangement": ["Caissons mobiles", "Armoires métalliques", "Armoires & meubles bois", "Rayonnages", "Dessertes & chariots"],
    "Assises": ["Fauteuils de bureau", "Chaises visiteurs", "Chaises de collectivité (réfectoire)"],
    "Tables": ["Tables pliantes & diverses", "Tables de réfectoire", "Tables de réunion", "Ensembles table + assises", "Tables rondes"],
    "Électroménager & divers": ["Froid (réfrigérateurs)", "Micro-ondes", "Présentoirs"],
    "Cloisons acoustiques": ["Cloisons pleines", "Cloisons vitrées & ensembles"]
  },
  "Équipement de protection, sécurité": {
    "Vêtements & pantalon de travail": [
      "Pantalons",
      "Sweat",
      "Gilets",
      "Veste Softshell",
      "Polaires",
      "Manteaux",
      "Vêtements de pluie",
      "Vêtements à usage unique",
      "Ceintures",
      "Bonnet",
      "Genouillères"
    ],
    "Harnais & kit antichute": [
      "Harnais",
      "Kits anti-chute",
      "Anti-chute",
      "Lignes de vie",
      "Longes",
      "Connecteurs"
    ],
    "Chaussures de sécurité, chaussettes": [
      "Chaussures de sécurité pour homme",
      "Lacets",
      "Chaussettes"
    ],
    "Gants de protection": [
      "Gants de manutention générale",
      "Gants de manutention de précision"
    ]
  },
  "Matériel de chantier": {
    "Bétonnières & accessoires": [
      "Bétonnière",
      "Accessoires pour bétonnières",
      "Accessoires pour bétonnière"
    ],
    "Protection de chantier": [
      "Adhésif de signalisation",
      "Panneaux de signalisation",
      "Traceurs chantier",
      "Equipement chantier",
      "Equipement Parking",
      "Equipement de voirie",
      "Mobilier Urbain",
      "Equipement pour collectivités",
      "Balisage, Piquets",
      "Bâches, films"
    ],
    "Accès, travail en hauteur": [
      "Marchepieds, escabeaux",
      "Plates-formes",
      "Echelles",
      "Echafaudage & accessoires",
      "Echafaudage",
      "Accessoires echafaudage"
    ],
    "Téléphones, tablettes de chantier & accessoires": [
      "Accessoires smartphone",
      "Smartphones et tablettes"
    ],
    "Diables, transpalettes": [
      "Diables, tranpalettes"
    ],
    "Compresseurs & accessoires": [
      "Compresseurs & accessoires"
    ],
    "Aménagement et équipement d'atelier": [],
    "Vibration, décapage & compactage béton": [],
    "Chauffage & traitement de l'air": [
      "Canon à air chaud, radiant gaz",
      "Ventilateur, extracteur air"
    ],
    "Nettoyage de chantier": [],
    "Alimentation et éclairage de chantier": [
      "Groupes électrogènes & accessoires",
      "Alimentation électrique",
      "Eclairage de chantier"
    ],
    "Confort du chantier": [
      "Sac de charbon",
      "Jerricans",
      "Sel de déneigement",
      "Granulés bois, allume feux, sac bûches",
      "Bûche de ramonage",
      "Graisse",
      "Gaz pour camping"
    ]
  },
  "Bois et panneaux": {
    "Panneau et dalle bois brut": [
      "Panneau contreplaqué",
      "Panneau et dalle OSB (plaque)",
      "Panneau et dalle particules (aggloméré)",
      "Panneau MDF",
      "Panneau lamellé-collé et panneau 3 plis",
      "Panneau technique Construction ossature bois",
      "Panneau PVC expansé"
    ],
    "Panneau décoratif, menuiserie et agencement": [
      "Panneau mélaminé",
      "Panneaux stratifiés",
      "Panneau PVC expansé",
      "Tablette mélaminé",
      "Bande de chant",
      "Essences fines",
      "Plan de travail bois",
      "Placage"
    ],
    "Bois de construction": [
      "Bois de charpente",
      "Bois de couverture",
      "Montant d'ossature bois",
      "Bois massif reconstitué",
      "Bois de chauffage"
    ],
    "Bois de coffrage": [
      "Bastaing de coffrage",
      "Chevron de coffrage",
      "Madrier de coffrage",
      "Piquet",
      "Planche de coffrage",
      "Planche rouge",
      "Plateau maçon"
    ],
    "Bois de menuiserie": [
      "Plot de bois",
      "Bois de menuiserie brute",
      "Carrelets menuiserie",
      "Lames à volet, barres, écharpes"
    ]
  },
  "Portes, fenêtres, menuiserie": {
    "Portes d'intérieur, bloc-portes": [
      "Portes d'intérieur, bloc-portes Déco",
      "Portes d'intérieur, bloc-portes planes",
      "Portes d'intérieur, bloc-portes techniques"
    ],
    "Huisseries": [
      "Huisseries/batis bois",
      "Autres produits - Huisseries C/CC",
      "Huisseries fin de chantier et C/CC"
    ],
    "Placards, dressing": [
      "Aménagement de placard",
      "Portes de placard",
      "Séparation de pièces"
    ],
    "Grilles, stores, marquises": [
      "Balconnet",
      "Grilles de défense et gardes corps",
      "Marquises",
      "Stores et occultations"
    ],
    "Portes d'entrée et de service": [
      "Portes d'entrée",
      "Portes de service"
    ],
    "Portes coulissantes, systèmes coulissants": [
      "Systèmes coulissants en applique",
      "Systèmes coulissants à galandage",
      "Accessoires pour systèmes coulissants"
    ],
    "Escaliers et échelles": [
      "Accessoires escaliers",
      "Echelles",
      "Escaliers"
    ],
    "Fenêtres de toit (Velux et et autres marques)": [
      "Fenêtres de toit (Velux et autres marques) dimensions standard",
      "Fenêtres de toit (Velux et autres marques) hors dimensions standard",
      "Fenêtres pour toit plat",
      "Fenêtres pour verrières",
      "Fenêtres zinc",
      "Meneaux pour fenêtres patrimoine",
      "Rénovation de fenêtres de toit",
      "Châssis",
      "Commandes électriques fenêtres de toit",
      "Pièces détachées fenêtres de toit",
      "Accessoires communs fenêtres de toit",
      "Isolation pour fenêtres de toit"
    ],
    "Tertiaire": [
      "Porte grand passage"
    ],
    "Volets": [
      "Volets roulants",
      "Volets battants",
      "Volets coulissants",
      "Persiennes",
      "Coffres de volets roulants"
    ],
    "Portes de garage": [
      "Portes de garage basculantes",
      "Portes de garage sectionnelles",
      "Portes de garage à enroulement",
      "Motorisation de portes de garage",
      "Accessoires portes de garage",
      "Abris et carport"
    ],
    "Fenêtres et portes-fenêtres sur mesure": [
      "Fenêtres et porte-fenêtres PVC",
      "Fenêtres et porte-fenêtres aluminium",
      "Fenêtres et porte-fenêtres bois",
      "Fenêtres et porte-fenêtres mixtes aluminium bois",
      "Formes particulières (demi-lune, oeil de boeuf)",
      "Accessoires pour fenêtres et portes-fenêtres"
    ],
    "Portails": [
      "Portails en aluminium",
      "Portails en PVC",
      "Portails composites",
      "Automatismes de portails",
      "Portillons"
    ]
  },
  "Terrasses et extérieurs": {
    "Terrasse bois, carrelage, sol extérieur": [
      "Terrasse bois",
      "Carrelage extérieur (terrasse, piscine)",
      "Dalles pierre reconstituée, béton ou terre cuite",
      "Dalles pierre naturelle",
      "Dalles gazon et graviers",
      "Pavés béton et pierre naturelle",
      "Agrégats décoratifs"
    ],
    "Clôtures": [
      "Clôtures bois, béton, métal",
      "Grillage et occultation",
      "Chaperons, chapeaux et piliers béton, pierre reconstituée et aluminium",
      "Garde-corps et balustrades"
    ],
    "Produits de mise en oeuvre extérieur": [
      "Produits de mise en oeuvre aménagement extérieur",
      "Produits de mise en oeuvre terrasses bois",
      "Accessoires dalles et pavés",
      "Accessoires clôtures",
      "Accessoires grillage",
      "Accessoires garde-corps",
      "Accessoires parements",
      "Produits d'entretien et de traitement"
    ],
    "Entretien de piscine": [
      "Produits de traitement et accessoires piscine",
      "Pompes et matériel électrique",
      "Liner et pvc armé",
      "Peinture et enduit piscine"
    ],
    "Murs extérieurs": [
      "Plaquettes de parement",
      "Gabion",
      "Murs et blocs végétalisables"
    ],
    "Décoration du jardin": [
      "Mobilier de jardin",
      "Bordures",
      "Pas japonais",
      "Galets et gravillons pour le jardin",
      "Traverses",
      "Eclairage de jardin",
      "Palis et piquets"
    ],
    "Portails": [
      "Portails en aluminium",
      "Portails en PVC",
      "Portails composites",
      "Automatismes de portails",
      "Portillons"
    ]
  },
  "Salle de bain, WC, sanitaires": {
    "Meubles salle de bain": [
      "Meuble vasque salle de bain",
      "Meuble rangement salle de bain",
      "Meuble lave-main",
      "Miroir et armoire de toilette",
      "Accessoires salle de bain",
      "Meubles Salle de bain"
    ],
    "Robinetterie": [
      "Kit de douche encastrable",
      "Robinets pour douche",
      "Robinets pour baignoire",
      "Robinets pour lavabo",
      "Robinets techniques",
      "Vidage et siphon"
    ],
    "Douche": [
      "Cabine de douche",
      "Colonne de douche",
      "Paroi de douche",
      "Receveur de douche",
      "Barre et pommeau de douche",
      "Accessoires de douche"
    ],
    "Cuisine": [
      "Meuble sous évier",
      "Evier",
      "Robinets évier de cuisine"
    ],
    "Lavabo et vasque": [
      "Lavabo",
      "Vasque",
      "Lave-main"
    ],
    "WC": [
      "Packs WC",
      "WC suspendus",
      "Bidet, urinoir",
      "Accessoires WC",
      "Robinetterie WC",
      "Chasse d'eau",
      "Réservoir",
      "Broyeurs"
    ],
    "Collectivité": [
      "WC collectivité",
      "Robinetterie de collectivité"
    ]
  },
  "Autres revêtements sol et mur": {
    "Parquet": [
      "Parquet massif",
      "Parquet contrecollé"
    ],
    "Vinyles (PVC, lino)": [
      "Sol PVC imitation parquet ou bois en lame",
      "Sol PVC imitation carrelage ou béton",
      "Sol PVC autres décors",
      "Sols Vinyles à la coupe",
      "Revêtement minéral composite"
    ],
    "Plinthes et accessoires autres revêtements": [
      "Plinthes et accessoires sol stratifié",
      "Plinthes et accessoires sol PVC",
      "Plinthes et accessoires parquet contrecollé",
      "Plinthes bois",
      "Plinthes blanches",
      "Plinthes alu",
      "Accessoires de pose parquet massif"
    ],
    "Sol stratifié": [
      "Sol stratifié bois foncé",
      "Sol stratifié bois naturel",
      "Sol stratifié bois gris",
      "Sol stratifié bois blanchi",
      "Sol stratifié pierre"
    ],
    "Moquette et fibres naturelles": [
      "Jonc de mer",
      "Moquette",
      "Sisal"
    ],
    "Lambris": [
      "Lambris bois",
      "Lambris PVC",
      "Accessoires lambris PVC"
    ],
    "Produits de mise en œuvre intérieur": [
      "Préparation des sols",
      "Isolation phonique sol",
      "Colle (parquet, sol souple)",
      "Nez de marche, profilés, barres de seuil",
      "Tasseaux et moulures",
      "Produits d'entretien et de traitement",
      "Trappes, couvercles, divers",
      "Confort et accessibilité"
    ]
  },
  "Carrelage intérieur": {
    "Carrelage sol intérieur": [
      "Carrelage imitation pierre",
      "Carrelage imitation béton",
      "Carrelage imitation parquet ou bois",
      "Carrelage imitation marbre",
      "Carrelage hexagonal",
      "Carrelage uni",
      "Carrelage décor",
      "Carrelage sol grand format",
      "Carrelage technique"
    ],
    "Carrelage mur salle de bain, crédence cuisine, faïence": [
      "Carrelage mur uni",
      "Carrelage mur imitation pierre",
      "Carrelage mur imitation béton",
      "Carrelage mur motifs",
      "Carrelage métro",
      "Carrelage mur imitation bois",
      "Carrelage mur imitation marbre",
      "Carrelage mur hexagonal"
    ],
    "Carrelage grand format et XXL": [
      "Carrelage grand format et XXL imitation pierre",
      "Carrelage grand format et XXL imitation béton",
      "Carrelage grand format et XXL imitation bois",
      "Carrelage grand format et XXL imitation marbre",
      "Carrelage grand format et XXL uni et décor"
    ],
    "Plinthes et accessoires carrelage": [
      "Plinthes et accessoires sol effet béton",
      "Plinthes et accessoires sol effet pierre",
      "Plinthes et accessoires sol effet uni",
      "Plinthes et accessoires sol effet bois",
      "Plinthes et accessoires carrelage technique",
      "Plinthes et accessoires sol effet marbre"
    ],
    "Mosaïque, galet, listel": [
      "Mosaïque",
      "Listel",
      "Galet"
    ],
    "Carreaux ciment": [
      "Carreaux de ciment",
      "Imitation carreaux de ciment"
    ],
    "Produits de mise en oeuvre carrelage": [
      "Colles à carrelage",
      "Etanchéité sous carrelage",
      "Croisillons",
      "Joint carrelage"
    ]
  },
  "Toiture": {
    "Tuiles": [
      "Tuiles terre cuite",
      "Tuiles béton",
      "Tuiles de verre",
      "Fixations des tuiles",
      "Accessoires tuiles"
    ],
    "Etanchéité, traitement de toiture": [
      "Etanchéité bitume",
      "Etanchéité synthétique",
      "Etanchéité liquide",
      "Etanchéité toits plats",
      "Accessoires communs d'étanchéité",
      "Traitement de toiture"
    ],
    "Fenêtres de toit (Velux et autres marques)": [
      "Fenêtres de toit (Velux et autres marques) dimensions standard",
      "Fenêtres de toit (Velux et autres marques) hors dimensions standard",
      "Fenêtres pour toit plat",
      "Fenêtres pour verrières",
      "Fenêtres zinc",
      "Meneaux pour fenêtres patrimoine",
      "Rénovation de fenêtres de toit",
      "Châssis",
      "Commandes électriques fenêtres de toit",
      "Pièces détachées fenêtres de toit",
      "Accessoires communs fenêtres de toit",
      "Isolation pour fenêtres de toit"
    ],
    "Conduits de fumée et tubage": [
      "Aération & désenfumage",
      "Fumisterie"
    ],
    "Ardoises, bardeaux": [
      "Ardoises naturelles",
      "Ardoises manufacturées",
      "Fixations ardoises",
      "Bardeaux",
      "Accessoires pour ardoises et bardeaux"
    ],
    "Gouttières, zinguerie": [
      "Gouttières et descentes zinc",
      "Gouttières et descentes PVC",
      "Gouttières galvanisées",
      "Gouttières et descentes cuivre",
      "Gouttières et descentes inox",
      "Evacuation d'eau de pluie pour toit plat (boîtes à eaux)",
      "Accessoires communs gouttières et descentes"
    ],
    "Photovoltaïque": [],
    "ITE, isolation des toitures": [
      "Sarking",
      "Caissons chevronnés",
      "Panneaux sandwich",
      "Accessoires ITE toiture"
    ],
    "Toitures métalliques": [
      "Bacs acier",
      "Toitures en cuivre",
      "Toitures en inox",
      "Toitures en zinc",
      "Toitures en plomb",
      "Toitures aluminium",
      "Fixations toitures métalliques",
      "Joints d'étanchéité toitures métalliques"
    ],
    "Composants de toiture": [
      "Abergement",
      "Accessoires d'égoût",
      "Bandes d'étanchéité",
      "Closoirs de faîtage",
      "Ecrans sous toiture",
      "Noues",
      "Pare-pluie",
      "Ornements",
      "Solins d'abergement",
      "Dispositifs arrêt neige",
      "Anti oiseaux"
    ],
    "Bardage, clins, panneaux": [
      "Bardage bois",
      "Bardage fibre-ciment",
      "Bardage PVC",
      "Bardage fibre de bois",
      "Bardage bois composite",
      "Bardage compact HPL"
    ],
    "Plaques de toiture": [
      "Plaques support de tuile",
      "Plaques ondulées grandes ondes",
      "Plaques ondulées petites ondes",
      "Plaques planes"
    ],
    "Bandeau de rive et sous-face": [
      "Planche de rive Bois",
      "Bandeaux de rive PVC - Accessoires",
      "Lambris Sous-face Bois",
      "Lambris Sous-face PVC",
      "Autres produis planches/bandeaux de rives",
      "Protège panne"
    ]
  },
  "Plâtre, isolation, plafonds": {
    "Plaques de plâtre et cloisons": [
      "Plaques de plâtre standard (BA13, BA15...)",
      "Plaques hydrofuges & environnement très humide",
      "Plaques acoustiques",
      "Plaques plafond",
      "Plaques pré-peintes",
      "Plaques feu",
      "Plaques haute dureté, sol et renforcées",
      "Plaques air pur",
      "Plaques multifonctions",
      "Carreaux de plâtre,terre cuite, béton cellulaire, autres cloisons"
    ],
    "ITI ( Isolation Thermique par l'Intérieur)": [
      "Doublage collé PSE",
      "Doublage collé laine minérale",
      "Doublage collé polyuréthane",
      "Laine de verre mur",
      "Laine de roche mur",
      "Panneaux polystyrène",
      "Polyuréthane mur",
      "Isolants alvéolaires",
      "Laine minérale ossature bois",
      "Isolant sous vide",
      "Accessoires ITI"
    ],
    "Plafonds": [
      "Dalles plafonds",
      "Ossatures plafonds",
      "Plaques pour plafond",
      "Accessoires plafonds",
      "Trappes plafonds",
      "Isolation plafonds",
      "Autres dalles de plafond"
    ],
    "Isolation phonique des murs": [
      "Laine de verre acoustique standard largeur 600mm",
      "Laine de verre acoustique technique largeur 900mm",
      "Laine de roche acoustique",
      "Isolants biosourcés pour cloisons",
      "Autres produits - Pour cloison",
      "Laine minérale acoustique",
      "Doublage mince acoustique"
    ],
    "Plâtres, enduits, mortiers": [
      "Plâtres (manuel, à projeter) et accessoires",
      "Enduits et mortiers",
      "Accessoires plâtres, enduits et mortiers"
    ],
    "Isolants biosourcés et naturels": [
      "Fibre de bois",
      "Ouate de cellulose",
      "Chanvre",
      "Ouate de polyester",
      "Laine de coton",
      "Liège",
      "Autres isolants biosourcés",
      "Accessoires isolants biosourcés"
    ],
    "Isolation des toitures": [
      "Isolation des combles",
      "Isolants minces",
      "Isolation des toits terrasses",
      "Toiture - sarking"
    ],
    "Ossatures métalliques et accessoires": [
      "Ossatures métalliques",
      "Accessoires plaques de plâtre"
    ],
    "ITE (Isolation Thermique par l'Extérieur)": [
      "ITE finition enduit",
      "ITE finition bardage - panneaux",
      "ITE sous bardage ventilé",
      "ITE : enduits de façade"
    ],
    "Isolation des sols": [
      "Polystyrène expansés sols",
      "Polystyrène extrudés sols",
      "Polyurethane sols",
      "Laine minérale sols",
      "Accessoires isolation des sols"
    ],
    "Isolation hottes et équipement thermiques industriels": [
      "Laine de verre - Lambda 40",
      "Laine de verre - Lambda 35",
      "Laine de roche - Lambda 34",
      "Polyuréthane",
      "Équipements thermiques industriels"
    ]
  },
  "Matériaux, gros oeuvre": {
    "Matériaux de construction": [
      "Blocs béton cellulaire",
      "Parpaings",
      "Briques",
      "Ciment chaux",
      "Mortiers, bétons secs, BPE",
      "Plâtres & enduits",
      "Agrégats (sable, gravier, gravillons)",
      "Aciers (treillis soudé, rond à béton, armature)",
      "Linteaux et prélinteaux",
      "Appuis de fenêtre, seuils, produits béton préfabriqués",
      "Boisseaux de cheminée",
      "Coffrage (Panneaux et carton de coffrage)",
      "Parements",
      "Etanchéité et protection",
      "Chimie du bâtiment (ragréage, mortier de réparation)"
    ],
    "Voirie, TP": [
      "Fonte de voirie",
      "Bordures et caniveaux",
      "Regards et boîtes",
      "Tuyaux, raccords et drains",
      "Géotextiles voirie TP",
      "Réseaux secs",
      "Adduction d'eau",
      "Mobilier urbain",
      "Soutènement et tallutage",
      "Produits de mise en oeuvre VRD"
    ],
    "Assainissement": [
      "Caniveaux bâtiment",
      "Drainage, épandage et filtration",
      "Equipement des sols PVC",
      "Fosses, microstations et filtres compacts",
      "Géotextiles assainissement",
      "Récupération des eaux pluviales",
      "Regards et buses d'assainissement",
      "Traitement des eaux",
      "Tubes et raccords PVC pour l'assainissement",
      "Assainissement non collectif (ANC)"
    ],
    "Planchers, dallages, chapes": [
      "Poutrelles précontraintes",
      "Entrevous (hourdis)",
      "Planelles",
      "Poutres béton",
      "Planchers collaborants",
      "Accessoires pour poutrelles",
      "Chapes allégées"
    ]
  },
  "Quincaillerie générale de bâtiment": {
    "Connecteurs metalliques": [
      "Connecteur métallique assemblage bois"
    ]
  },
  "Peinture, mastic, droguerie": {
    "Peinture": [
      "Peinture intérieure",
      "Peinture extérieure",
      "Bombe, peinture aérosol",
      "Peinture et traitement bois",
      "Peinture et traitement métal",
      "Enduis, mortier, plâtre",
      "Toile de verre"
    ],
    "Mastics, colles, mousses": [
      "Mastics, joints",
      "Colles",
      "Mousses expansives",
      "Adhésifs, rubans",
      "Pistolets mastic, calfeutrage & acccessoires"
    ],
    "Droguerie et entretien": [
      "Solvants, lessivage",
      "Eponges, chiffons, serpillères",
      "Balais, brosses, raclettes"
    ]
  },
  "Plomberie": {
    "Raccords laiton": [
      "Raccord laiton à visser",
      "Raccords automatiques"
    ],
    "Tubes et raccords PE": [
      "Tubes PE",
      "Raccords PE"
    ],
    "Accessoires plomberie": [
      "Joints plomberie",
      "Flexible",
      "Robinet d'arrêt",
      "Nourrice plomberie",
      "Manomètre, régulation de pression d'eau",
      "Collier de serrage, rosace, patte à vis",
      "Accessoires Salle de bain"
    ],
    "Accessoires chauffe-eaux": [
      "Accessoires Chauffe-eau",
      "Accessoires chaudière",
      "Accessoires radiateurs"
    ],
    "Tubes et raccords PER": [
      "Tubes PER",
      "Raccords PER"
    ],
    "Tubes et raccords PVC Evacuation d'eau": [
      "Tubes PVC",
      "Raccords PVC",
      "Colle PVC"
    ],
    "Raccordement gaz": [
      "Gaz naturel",
      "Gaz Butane",
      "Gaz Propane",
      "Accessoires gaz"
    ],
    "Tubes et raccords multicouches": [
      "Tubes multicouches",
      "Raccords multicouches"
    ],
    "Tubes et raccords cuivre": [
      "Tubes cuivre",
      "Raccords cuivre"
    ],
    "Plomberie sanitaires": [
      "Abattants WC",
      "Accessoires WC",
      "Accessoires salle de bain",
      "Accessoires robinetterie",
      "Accessoires machine à laver",
      "Accessoires de cuisine"
    ],
    "Outils du plombier": [
      "Déboucheur de canalisation",
      "Etancheité plomberie",
      "Pince à sertir, clé lavabo",
      "Coupe tube pour plombier"
    ]
  },
  "Électricité, ventilation": {
    "Radiateur électrique": [
      "Radiateur à inertie",
      "Radiateur rayonnant",
      "Thermostat",
      "Sèche-serviette"
    ],
    "Matériel électrique": [
      "Tableau électrique",
      "Coffret électrique",
      "Disjoncteur",
      "Delesteur électrique",
      "Coffret de communication",
      "Coupe circuit",
      "Interrupteur sectionneur",
      "Fusible",
      "Parafoudre",
      "Télérupteur",
      "Contacteur",
      "Répartiteur",
      "Interrupteur différentiel",
      "Déclencheur",
      "Commandes",
      "Bloc différentiel",
      "Protection modulaire - autres produits"
    ],
    "Gaines et câbles électriques": [
      "Fils et câbles électriques",
      "Goulotte électrique",
      "Gaine électrique",
      "Fixation cable électrique",
      "Borne et domino électrique",
      "Boite de dérivation",
      "Enrouleur, rallonge et multiprise",
      "Boite d'encastrement",
      "Mise à la terre",
      "Gaines et câbles électriques - autres produits"
    ],
    "Outils électricien, multimètre": [
      "Multimètre",
      "Couteau, pince, tournevis électricien",
      "Outillage de l'électricien - autres produits"
    ],
    "Eclairage": [
      "Eclairage extérieur",
      "Ampoule, lampe",
      "Starter néon et ballast",
      "Connecteur, douille et accessoires",
      "Eclairage intérieur",
      "Lampe frontale",
      "Lampe torche - baladeuse",
      "Piles",
      "Accessoires éclairage",
      "Eclairage - autres produits"
    ],
    "Domotique, connectique": [
      "Pilotage de l'éclairage",
      "Visiophone et sonnette",
      "Alarme, sécurité",
      "Sécurité et domotique - autres produits"
    ],
    "Traitement et transmission du signal": [
      "Traitement du signal"
    ],
    "Appareillage électrique": [
      "Prises électriques et interrupteurs",
      "Autres produits - Appareillage électrique",
      "Boitier électrique"
    ],
    "Ventilation": [
      "VMC",
      "Extracteurs",
      "Ventilation - autres produits"
    ]
  }
};

export const BT_CATEGORIES = Object.keys(BT_TAXONOMY);

export function btFamilies(category: string) {
  return Object.keys(BT_TAXONOMY[category] ?? {});
}

export function btSubFamilies(category: string, family: string) {
  return BT_TAXONOMY[category]?.[family] ?? [];
}

const UNITS = ["unité", "m²", "m³", "ml", "kg", "tonne", "palette", "sac", "lot"];

/** Provenance du matériau, telle qu'elle se déclare dans un diagnostic PEMD. */
/** Les trois provenances les plus courantes du dépôt viennent en tête. */
export const BT_ORIGINS = [
  "Surplus de chantier",
  "Dépose préservante",
  "Déstockage neuf",
  "Reconditionné",
  "Occasion réemploi",
  "Recyclé upcyclé",
];

/** Type de donateur : qui nous donne les matériaux. */
export const BT_PROFILES = [
  "Artisans, professionnels du BTP, organisations PRO",
  "Déchèteries publiques",
  "Distributeurs de matériaux",
  "Maîtres d'ouvrage, architectes, maîtres d'œuvre",
  "Entreprises de recyclage",
  "Recycleries et ressourceries généralistes",
  "Particulier",
];

/** Matières proposées d'origine. L'équipe en ajoute d'autres via `btOptions`. */
export const BT_MATERIALS = [
  "Bois massif",
  "Grès cérame",
  "Céramique",
  "Métal",
  "PVC",
  "Liège",
  "Acier",
  "Plastique PEHD",
  "Plastique",
  "Aluminium",
  "Verre",
  "Inox",
  "Laine de verre",
  "Stratifié",
  "Porcelaine",
  "Verre trempé",
  "Bois aggloméré",
  "Plastique recyclé",
  "Béton",
  "Tissu",
  "Miroir",
  "Pierre",
  "Terre cuite",
  "Résine plastique",
];

/** Unité dans laquelle sont saisies les dimensions. */
export const BT_DIMENSION_UNITS = ["mm", "cm", "m"];
/** Les cinq états de Leboncoin, mot pour mot (voir `btCondition`). */
const CONDITIONS = ["État neuf", "Très bon état", "Bon état", "État satisfaisant", "Pour pièces"];

/**
 * Ancien état → état actuel. Sert à l'import Excel (un fichier préparé avec
 * l'ancienne liste reste importable) et à la migration des fiches existantes.
 */
const LEGACY_CONDITIONS: Record<string, string> = {
  Neuf: "État neuf",
  Déstockage: "État neuf",
  "Très bon": "Très bon état",
  Reconditionné: "Très bon état",
  Bon: "Bon état",
  Usagé: "État satisfaisant",
  "À reconditionner": "État satisfaisant",
  "À rénover": "État satisfaisant",
};

const currentCondition = (value: string | undefined) =>
  value && CONDITIONS.includes(value) ? value : (value && LEGACY_CONDITIONS[value]) || "Bon état";


/** Appel OpenAI en JSON strict, partagé par les deux passes du classement. */
async function callChat<T>(apiKey: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    error?: { message?: string };
  };
  if (!response.ok) throw new ConvexError(payload.error?.message ?? "Erreur OpenAI.");
  const content = payload.choices?.[0]?.message?.content;
  if (!content) throw new ConvexError("Réponse vide du modèle.");
  return JSON.parse(content) as T;
}

/* ─── Classement dans l'arborescence ───────────────────────────────────────
 *
 * Demander à un modèle de choisir parmi 578 sous-familles en une passe donne
 * des résultats inégaux : il invente des libellés voisins, ou renonce et rend
 * null. On procède donc en trois temps, du plus fiable au plus incertain :
 *
 * 1. la vision décrit le matériau (elle est bonne à ça) ;
 * 2. un score lexical local retient les vingt-cinq feuilles les plus proches ;
 * 3. le modèle n'a plus qu'à désigner un NUMÉRO dans cette courte liste.
 *
 * Comme la feuille détermine sa famille et sa catégorie, le chemin est
 * cohérent par construction. Et si le modèle échoue, la meilleure
 * correspondance locale sert de filet : les trois champs restent remplis.
 */

/** Feuille de l'arborescence, avec son chemin complet. */
type Leaf = { category: string; family: string; subFamily: string };

let leafIndex: Array<Leaf & { tokens: Set<string> }> | null = null;
/** Fréquence de chaque mot dans l'arborescence, pour pondérer les rares. */
let tokenFrequency: Map<string, number> | null = null;

const STOPWORDS = new Set([
  "de", "des", "du", "la", "le", "les", "et", "en", "pour", "aux", "au", "a",
  "sur", "sous", "par", "avec", "autres", "autre", "produits", "produit",
  "accessoires", "divers",
]);

function normalize(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenize(value: string) {
  return new Set(
    normalize(value)
      .split(" ")
      .filter((token) => token.length > 2 && !STOPWORDS.has(token)),
  );
}

function buildLeafIndex() {
  if (leafIndex && tokenFrequency) return leafIndex;
  const leaves: Array<Leaf & { tokens: Set<string> }> = [];
  for (const [category, families] of Object.entries(BT_TAXONOMY)) {
    for (const [family, subFamilies] of Object.entries(families)) {
      if (subFamilies.length === 0) {
        // Une famille sans sous-famille reste une destination valable.
        leaves.push({
          category,
          family,
          subFamily: "",
          tokens: tokenize(`${category} ${family}`),
        });
        continue;
      }
      for (const subFamily of subFamilies) {
        leaves.push({
          category,
          family,
          subFamily,
          // Le chemin entier nourrit le score : « tuiles » seul est ambigu,
          // « toiture tuiles terre cuite » ne l'est plus.
          tokens: tokenize(`${category} ${family} ${subFamily}`),
        });
      }
    }
  }
  const frequency = new Map<string, number>();
  for (const leaf of leaves) {
    for (const token of leaf.tokens) frequency.set(token, (frequency.get(token) ?? 0) + 1);
  }
  leafIndex = leaves;
  tokenFrequency = frequency;
  return leaves;
}

/**
 * Poids d'un mot : les rares décident, les banals départagent.
 *
 * Sans cela, « béton » — présent dans des dizaines de branches — pèserait
 * autant que « parpaing », qui n'en désigne qu'une.
 */
function tokenWeight(token: string) {
  const total = leafIndex?.length ?? 1;
  return Math.log(total / (1 + (tokenFrequency?.get(token) ?? 0))) + 0.5;
}

/**
 * Feuilles les plus proches d'une description, par recouvrement pondéré.
 *
 * `onlyCategory` restreint la recherche au rayon déjà décidé : sans ce garde-
 * fou, un mot commun ramènerait des feuilles d'un autre bout du catalogue.
 */
function candidateLeaves(query: string, limit = 25, onlyCategory?: string) {
  const leaves = buildLeafIndex().filter(
    (leaf) => !onlyCategory || leaf.category === onlyCategory,
  );
  const queryTokens = [...tokenize(query)];
  if (queryTokens.length === 0) return [];
  const normalizedQuery = normalize(query);

  return leaves
    .map((leaf) => {
      let score = 0;
      for (const token of queryTokens) {
        const weight = tokenWeight(token);
        if (leaf.tokens.has(token)) {
          score += 3 * weight;
          continue;
        }
        // Pluriels et variantes proches : « parpaing » doit rejoindre
        // « parpaings », sans pour autant rapprocher « bloc » de « blocage ».
        const nearMatch = [...leaf.tokens].some(
          (leafToken) =>
            Math.abs(leafToken.length - token.length) <= 3 &&
            Math.min(leafToken.length, token.length) >= 5 &&
            (leafToken.startsWith(token) || token.startsWith(leafToken)),
        );
        if (nearMatch) score += 2.2 * weight;
      }
      // Le libellé de la feuille cité tel quel dans la description l'emporte.
      const leafLabel = normalize(leaf.subFamily || leaf.family);
      if (leafLabel.length > 4 && normalizedQuery.includes(leafLabel)) score += 8;
      return { leaf, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/**
 * Toutes les feuilles d'une catégorie, les plus proches de la description en
 * tête.
 *
 * Une fois le rayon décidé, il ne reste au pire que 77 sous-familles : le
 * modèle peut les voir TOUTES. La présélection lexicale ne servait qu'à tenir
 * dans une liste courte sur les 582 feuilles du catalogue — appliquée à une
 * seule catégorie, elle ne faisait plus qu'une chose, cacher la bonne réponse
 * quand la description n'employait pas les mots du référentiel (« placo » pour
 * « plaque de plâtre »). On garde son classement, on jette sa coupe.
 */
function leavesOfCategory(category: string, query: string) {
  const scored = new Map(
    candidateLeaves(query, Number.MAX_SAFE_INTEGER, category).map((entry) => [
      `${entry.leaf.family}›${entry.leaf.subFamily}`,
      entry.score,
    ]),
  );
  return buildLeafIndex()
    .filter((leaf) => leaf.category === category)
    .map((leaf) => ({
      leaf: { category: leaf.category, family: leaf.family, subFamily: leaf.subFamily },
      score: scored.get(`${leaf.family}›${leaf.subFamily}`) ?? 0,
    }))
    .sort((a, b) => b.score - a.score);
}

/**
 * Remplit la fiche d'un matériau à partir de ses photos.
 *
 * L'unité de vente est la décision la plus lourde : elle commande le prix et le
 * stock. Le modèle doit la déduire de la nature du matériau — un isolant au m²,
 * du gravat à la tonne, une porte à l'unité — et non la choisir au hasard.
 */
export const analyzeMaterialPhotos = action({
  args: { storageIds: v.array(v.id("_storage")), extraDetails: v.optional(v.string()) },
  handler: async (ctx, { storageIds, extraDetails }): Promise<MaterialAnalysis> => {
    await ctx.runQuery(internal.batire.assertCanAnalyze, {});
    if (storageIds.length === 0) throw new ConvexError("Aucune photo à analyser.");

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new ConvexError("Clé OpenAI absente du déploiement Convex.");

    const urls = await Promise.all(storageIds.slice(0, 6).map((id) => ctx.storage.getUrl(id)));
    const imageUrls = urls.filter((url): url is string => Boolean(url));
    if (imageUrls.length === 0) throw new ConvexError("Photos introuvables en stockage.");

    // Les précisions de l'équipe sont une observation de terrain : quelqu'un a
    // eu l'objet en main. Elles priment sur tout ce que le modèle croit voir,
    // et elles servent aussi bien à décrire qu'à ranger — d'où leur reprise
    // dans les deux passes de classement plus bas.
    const notes = extraDetails?.trim() ?? "";
    const notesBlock = notes
      ? `PRÉCISIONS DE L'ÉQUIPE — PRIORITÉ ABSOLUE
« ${notes} »
Ces mots ont été saisis par la personne qui a l'objet sous les yeux. Ils sont
vrais. S'ils nomment l'objet, sa matière, ses dimensions ou son état, reprends-
les tels quels : ils l'emportent sur ta lecture des photos, y compris quand la
photo semble dire autre chose. Ne les contredis jamais, ne les ignore jamais.
Ils peuvent être écrits en style télégraphique (mots-clés, abréviations de
chantier) : c'est normal, interprète-les dans le vocabulaire du bâtiment.

`
      : "";

    const prompt = `${notesBlock}Tu es responsable du dépôt de matériaux de construction de seconde main « Bâtire ».
Analyse toutes les photos ensemble : étiquettes, marquages, sections, état, quantité visible, palettes.
Rédige la fiche d'un professionnel du bâtiment qui vend à d'autres professionnels et à des particuliers avertis : précis, concret, sans emphase commerciale.

MÉTHODE
- Commence par identifier CE QU'EST l'objet, avant tout autre détail. Un vantail posé contre un mur reste une porte ; un tas de plaques reste des plaques.
- Ne renseigne un champ que sur une trace réelle : un texte lu sur une étiquette, une graduation, un marquage, une référence, ou une précision de l'équipe.
- Un doute se solde par null, jamais par une valeur plausible. Une fiche incomplète se complète en dix secondes ; une fiche fausse part en ligne et se vend mal.
- Signale dans « aiNotes » tout ce que tu as déduit sans le lire, pour qu'un humain le vérifie.

RÈGLES ABSOLUES
- N'invente JAMAIS une dimension, une norme, une marque, une matière ou une performance : si ce n'est pas lisible sur la photo ou fourni, mets null.
- L'unité de vente découle de la nature du matériau : isolant, carrelage, parquet, bardage → m² ; sable, gravats, terre → tonne ; bois de charpente, corniche, tube → ml ; béton, remblai → m³ ; porte, fenêtre, radiateur, sanitaire → unité ; ciment, enduit → sac ; lot hétérogène → lot ; conditionnement complet → palette.
- La quantité s'exprime dans cette unité, d'après ce que montrent les photos (nombre de plaques, de palettes, longueur du tas). Dans le doute, null.
- Le prix est un prix POUR UNE UNITÉ de vente, en euros, cohérent avec le marché du réemploi : nettement sous le neuf, ajusté à l'état.
- La description fait 3 à 6 phrases : ce que c'est, ses dimensions et sa matière, son état réel avec ses défauts. RIEN D'AUTRE.
- INTERDIT d'évoquer les usages, les projets ou les destinataires : pas de « idéal pour », « parfait pour », « convient à », « permet de », « s'utilise en », ni aucune suggestion de chantier. L'acheteur est un professionnel, il sait à quoi sert le matériau — le lui expliquer sonne faux et allonge la fiche pour rien.
- Décris ce que tu vois, pas ce qu'on pourrait en faire.

Réponds UNIQUEMENT en JSON valide :
{
  "title": "titre court et cherchable : matériau, dimension marquante, matière",
  "description": "3 à 6 phrases",
  "productLabel": "LE NOM DE L'OBJET d'abord, puis ses précisions : « porte intérieure bois alvéolaire », « plaque de plâtre BA13 hydrofuge », « radiateur électrique à inertie ». Jamais une couleur, une finition ou une matière seule : une porte laquée blanche est une PORTE, pas de la peinture.",
  "productKeywords": ["4 à 8 mots-clés métier : nature de l'objet, matière, format. Aucune couleur seule."],
  "condition": "une valeur EXACTE parmi ${JSON.stringify(CONDITIONS)}",
  "unit": "une valeur EXACTE parmi ${JSON.stringify(UNITS)}",
  "quantity": nombre dans cette unité ou null,
  "price": prix pour une unité en euros ou null,
  "packaging": "conditionnement (palette de 60 sacs…) ou null",
  "lengthCm": nombre ou null,
  "widthCm": nombre ou null,
  "heightCm": nombre ou null,
  "thicknessMm": nombre ou null,
  "weightKg": nombre ou null,
  "brand": "marque lue sur l'étiquette ou null",
  "modelReference": "référence fabricant lue ou null",
  "materials": ["les matières constitutives, valeurs EXACTES prises dans cette liste, [] si aucune ne correspond : ${JSON.stringify(BT_MATERIALS)}"],
  "material": "la matière en toutes lettres si aucune de la liste ne convient, sinon null",
  "color": "couleur dominante ou null",
  "standards": "normes visibles (CE, NF, classe d'emploi…) ou null",
  "technicalNotes": "caractéristiques techniques lues (lambda, section, résistance…) ou null",
  "aiConfidence": nombre entre 0 et 1,
  "aiNotes": "ce qu'un humain doit vérifier avant publication"
}${notes ? `\n\nRappel : les précisions de l'équipe ci-dessus priment sur les photos.` : ""}`;

    // Modèle réglable par variable d'environnement : la qualité des fiches en
    // dépend plus que de tout le reste, et le réglage doit pouvoir suivre les
    // sorties d'OpenAI sans redéployer les 7 apps.
    const model = process.env.BATIRE_ANALYSIS_MODEL?.trim() || "gpt-4o";

    const result = await callChat<MaterialAnalysis>(apiKey, {
      model,
      temperature: 0.2,
      max_tokens: 1400,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "user",
          content: [
            ...imageUrls.map((url) => ({
              type: "image_url",
              image_url: { url, detail: "high" },
            })),
            { type: "text", text: prompt },
          ],
        },
      ],
    });

    // Le modèle reste un assistant : on ne laisse entrer que des valeurs du
    // référentiel, sans quoi la fiche serait invalide à l'enregistrement.
    // ── Classement dans l'arborescence ────────────────────────────────
    //
    // La catégorie se décide SÉPARÉMENT, sur une liste de quinze entrées : un
    // modèle y est quasi infaillible, alors que noyée dans 578 feuilles la
    // même décision dérape (une porte laquée finissait en « Peinture »). La
    // recherche de la feuille se fait ensuite dans cette seule catégorie.
    const label = (result.productLabel ?? result.title ?? "").trim();
    // Les notes de l'équipe entrent aussi dans le classement : elles nomment
    // souvent l'objet mieux que la photo (« placo hydro 13mm »), et sans elles
    // le rangement repartait de la seule lecture du modèle — c'est-à-dire de
    // l'erreur qu'elles étaient justement censées corriger.
    const description = [
      // Le nom de l'objet compte double : les mots incidents — couleur,
      // marque — ne doivent pas peser autant que sa nature.
      label,
      label,
      notes,
      (result.productKeywords ?? []).join(" "),
      result.material,
    ]
      .filter(Boolean)
      .join(" ");
    /** Ce qu'on montre au modèle pour ranger : le nom, puis les mots de l'équipe. */
    const subject = [label, notes ? `précisions de l'équipe : « ${notes} »` : ""]
      .filter(Boolean)
      .join(", ");

    let chosenCategory: string | null = null;
    if (subject) {
      const categoryList = BT_CATEGORIES.map((name, index) => `${index + 1}. ${name}`).join("\n");
      const categoryPick = await callChat<{ choice?: number }>(apiKey, {
        // Même modèle que l'analyse : le rayon commande tout le rangement qui
        // suit, une erreur ici ne se rattrape plus en aval.
        model,
        temperature: 0,
        max_tokens: 40,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "user",
            content: `Dans quel rayon d'un négoce de matériaux ranger : ${subject} ?

${categoryList}

Réponds {"choice": N}. Range l'objet selon CE QU'IL EST, jamais selon sa couleur ni sa finition.${
              notes ? " Les précisions de l'équipe font foi." : ""
            }`,
          },
        ],
      }).catch(() => ({ choice: 0 }));
      const index = Number(categoryPick?.choice ?? 0);
      if (Number.isInteger(index) && index >= 1 && index <= BT_CATEGORIES.length) {
        chosenCategory = BT_CATEGORIES[index - 1];
      }
    }

    // Rayon connu : le modèle voit toutes les sous-familles de ce rayon.
    // Rayon inconnu : on retombe sur une présélection lexicale, seule façon de
    // ne pas lui présenter les 582 feuilles du catalogue.
    const candidates = chosenCategory
      ? leavesOfCategory(chosenCategory, description)
      : candidateLeaves(description, 25);
    let chosen: Leaf | null = null;

    if (candidates.length > 0) {
      const list = candidates
        .map(
          (entry, index) =>
            `${index + 1}. ${entry.leaf.family}${entry.leaf.subFamily ? ` › ${entry.leaf.subFamily}` : ""}`,
        )
        .join("\n");

      // Seconde décision, sans image et sans texte libre : le modèle ne peut
      // plus qu'indiquer un numéro, donc plus rien à mal orthographier.
      const pick = await callChat<{ choice?: number }>(apiKey, {
        model,
        temperature: 0,
        max_tokens: 60,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "user",
            content: `Objet : ${subject || description}${chosenCategory ? `, rangé dans « ${chosenCategory} »` : ""}.

Rangements possibles :
${list}

Réponds {"choice": N} avec le numéro le plus juste, ou {"choice": 0} si aucun ne convient.
La liste est classée par proximité de vocabulaire, pas par justesse : lis-la en entier avant de choisir.`,
          },
        ],
      }).catch(() => ({ choice: 0 }));

      const index = Number(pick?.choice ?? 0);
      if (Number.isInteger(index) && index >= 1 && index <= candidates.length) {
        chosen = candidates[index - 1].leaf;
      } else if (candidates[0].score > 0) {
        // Filet : la meilleure correspondance lexicale, mais seulement si elle
        // partage vraiment du vocabulaire avec l'objet. Sinon on s'arrête à la
        // catégorie — un rangement au hasard coûte plus qu'un champ vide.
        chosen = candidates[0].leaf;
      }
    }

    if (chosen) {
      result.category = chosen.category;
      result.family = chosen.family;
      result.subcategory = chosen.subFamily || null;
    } else if (chosenCategory) {
      // La catégorie est sûre même sans feuille : on la garde, elle vaut mieux
      // que le premier rayon venu.
      result.category = chosenCategory;
      result.family = null;
      result.subcategory = null;
    } else {
      if (!BT_CATEGORIES.includes(result.category)) result.category = BT_CATEGORIES[0];
      result.family = null;
      result.subcategory = null;
    }

    // Les matières ne sont retenues que si elles existent au référentiel : la
    // liste du formulaire est fermée, une valeur inventée n'y serait pas
    // sélectionnable et disparaîtrait au premier enregistrement.
    const knownMaterials = new Map(
      BT_MATERIALS.map((value) => [value.toLocaleLowerCase("fr-FR"), value]),
    );
    result.materials = [
      ...new Set(
        (result.materials ?? [])
          .map((value) => knownMaterials.get(String(value).trim().toLocaleLowerCase("fr-FR")))
          .filter((value): value is string => Boolean(value)),
      ),
    ];
    if (result.materials.length > 0) result.material = result.materials.join(", ");

    result.condition = currentCondition(result.condition);
    if (!UNITS.includes(result.unit)) result.unit = "unité";
    const positive = (value: unknown) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    };
    result.quantity = positive(result.quantity);
    result.price = positive(result.price);
    result.lengthCm = positive(result.lengthCm);
    result.widthCm = positive(result.widthCm);
    result.heightCm = positive(result.heightCm);
    result.thicknessMm = positive(result.thicknessMm);
    result.weightKg = positive(result.weightKg);
    return result;
  },
});

/* ─── Messagerie ───────────────────────────────────────────────────────────── */

/** Un fil de discussion par client et par matériau. */
function threadKey(clientId: string, materialId: string | undefined) {
  return `${clientId}::${materialId ?? "general"}`;
}

export const sendMessage = mutation({
  args: {
    materialId: v.optional(v.id("btMaterials")),
    body: v.string(),
    /** Fil visé quand l'équipe répond : sans lui, on écrirait à soi-même. */
    clientId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await requireUser(ctx);
    const body = args.body.trim();
    if (!body) throw new ConvexError("Le message est vide.");

    const material = args.materialId ? await ctx.db.get(args.materialId) : null;
    // C'est le fil visé qui fait la réponse de l'équipe, pas le rôle de celui
    // qui écrit : un salarié qui pose une question depuis la boutique écrit sur
    // SON fil, comme n'importe quel client. Exiger un `clientId` de tout membre
    // de l'équipe fermait la messagerie publique à tout le personnel.
    // La permission se lit avec `hasCrmPermission` : passer par la query
    // publique `permissions.myAccess` fait référencer `api` depuis sa propre
    // définition, et TypeScript abandonne l'inférence de cette mutation.
    const fromStaff =
      Boolean(args.clientId) && (await hasCrmPermission(ctx, PAGE_DEMANDES, "read"));

    // Le fil appartient au client : quand l'équipe répond, on reprend ses
    // coordonnées du fil existant plutôt que celles du salarié. Hors réponse de
    // l'équipe, on écrit sur son propre fil quoi qu'annonce l'appelant : un
    // `clientId` reçu d'ailleurs écrirait dans la messagerie d'un tiers.
    let clientId = identity.subject;
    let clientName = formatUserName(identity);
    let clientEmail = identity.email ?? "";
    if (fromStaff) {
      const previous = await ctx.db
        .query("btMessages")
        .withIndex("by_client", (q) => q.eq("clientId", args.clientId!))
        .first();
      clientId = args.clientId!;
      clientName = previous?.clientName ?? clientName;
      clientEmail = previous?.clientEmail ?? "";
    }

    const messageId = await ctx.db.insert("btMessages", {
      materialId: args.materialId,
      materialTitle: material?.title ?? "Discussion générale",
      clientId,
      clientName,
      clientEmail,
      body,
      fromStaff,
      authorName: formatUserName(identity),
      readByStaff: fromStaff,
      readByClient: !fromStaff,
      createdAt: Date.now(),
    });
    // Le client ne surveille pas la messagerie : une réponse de l'équipe le
    // rejoint par email. Dans l'autre sens, l'équipe voit le fil dans le CRM.
    if (fromStaff && clientEmail) {
      await ctx.scheduler.runAfter(0, internal.batireEmails.sendNewMessage, {
        to: clientEmail,
        name: clientName,
        materialTitle: material?.title ?? "votre demande",
        body,
      });
    }
    return messageId;
  },
});

/** Messages du client connecté, groupés par fil. */
export const myMessages = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    return await ctx.db
      .query("btMessages")
      .withIndex("by_client", (q) => q.eq("clientId", identity.subject))
      .order("asc")
      .collect();
  },
});

/** Fils vus par l'équipe, le plus récemment actif en tête. */
export const listThreads = query({
  args: {},
  handler: async (ctx) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    const messages = await ctx.db.query("btMessages").order("desc").take(1000);
    const threads = new Map<
      string,
      {
        key: string;
        clientId: string;
        clientName: string;
        clientEmail: string;
        materialId: Id<"btMaterials"> | undefined;
        materialTitle: string;
        lastMessage: string;
        lastAt: number;
        unread: number;
        messages: typeof messages;
      }
    >();
    for (const message of messages) {
      const key = threadKey(message.clientId, message.materialId);
      const thread = threads.get(key);
      if (!thread) {
        threads.set(key, {
          key,
          clientId: message.clientId,
          clientName: message.clientName,
          clientEmail: message.clientEmail,
          materialId: message.materialId,
          materialTitle: message.materialTitle,
          lastMessage: message.body,
          lastAt: message.createdAt,
          unread: message.fromStaff || message.readByStaff ? 0 : 1,
          messages: [message],
        });
      } else {
        thread.messages.push(message);
        if (!message.fromStaff && !message.readByStaff) thread.unread++;
      }
    }
    // Fiche du matériau discuté, résolue une fois par matériau : la colonne
    // récapitulative du CRM montre l'objet dont il est question, sans que
    // l'équipe ait à ouvrir la fiche dans un autre onglet.
    const materialIds = [
      ...new Set(
        [...threads.values()]
          .map((thread) => thread.materialId)
          .filter((id): id is Id<"btMaterials"> => Boolean(id))
          .map((id) => String(id)),
      ),
    ] as Array<Id<"btMaterials">>;
    const materialById = new Map(
      await Promise.all(
        materialIds.map(async (id) => {
          const material = await ctx.db.get(id);
          if (!material) return [String(id), null] as const;
          return [
            String(id),
            {
              _id: material._id,
              title: material.title,
              reference: material.reference,
              category: material.category,
              family: material.family,
              subcategory: material.subcategory,
              condition: material.condition,
              unit: material.unit,
              price: material.price,
              quantity: material.quantity,
              status: material.status,
              published: material.published ?? false,
              depot: material.depot,
              location: material.location,
              qrReference: material.qrReference,
              // Une seule photo : la vignette suffit au récapitulatif, et
              // chaque URL signée de plus est de l'egress payé pour rien.
              photoUrl: material.photos[0] ? await ctx.storage.getUrl(material.photos[0]) : null,
            },
          ] as const;
        }),
      ),
    );

    return [...threads.values()].map((thread) => ({
      ...thread,
      material: thread.materialId ? materialById.get(String(thread.materialId)) ?? null : null,
      firstAt: thread.messages.reduce(
        (oldest, message) => Math.min(oldest, message.createdAt),
        thread.lastAt,
      ),
      messageCount: thread.messages.length,
      messages: [...thread.messages].sort((a, b) => a.createdAt - b.createdAt),
    }));
  },
});

/** Fil d'une demande de retrait : le client (compte Clerk, sinon la commande) et le matériau. */
const orderThreadClientId = (order: Doc<"btOrders">) => order.userId ?? `order:${order._id}`;

export const orderMessages = query({
  args: { orderId: v.id("btOrders") },
  handler: async (ctx, { orderId }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    const order = await ctx.db.get(orderId);
    if (!order) return [];
    const messages = await ctx.db.query("btMessages").withIndex("by_client", q => q.eq("clientId", orderThreadClientId(order))).take(500);
    return messages.filter(message => message.materialId === order.materialId).sort((a, b) => a.createdAt - b.createdAt);
  },
});

/** Message de l'équipe au client d'une demande : enregistré dans son fil et envoyé par email. */
export const sendOrderMessage = mutation({
  args: { orderId: v.id("btOrders"), body: v.string() },
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const identity = await requireUser(ctx);
    const body = args.body.trim();
    if (!body) throw new ConvexError("Le message est vide.");
    if (body.length > 5000) throw new ConvexError("Message trop long (5 000 caractères maximum).");
    const order = await ctx.db.get(args.orderId);
    if (!order) throw new ConvexError("Demande introuvable.");
    const clientId = orderThreadClientId(order);
    const clientName = `${order.customer.firstName} ${order.customer.lastName}`.trim();
    // Les messages du client restés sans réponse sont lus dès que l'équipe répond.
    for (const message of await ctx.db.query("btMessages").withIndex("by_client", q => q.eq("clientId", clientId)).take(500)) {
      if (!message.fromStaff && !message.readByStaff && message.materialId === order.materialId) await ctx.db.patch(message._id, { readByStaff: true });
    }
    const messageId = await ctx.db.insert("btMessages", {
      materialId: order.materialId, materialTitle: order.materialTitle, clientId, clientName, clientEmail: order.customer.email,
      body, fromStaff: true, authorName: formatUserName(identity), readByStaff: true, readByClient: false, createdAt: Date.now(),
    });
    await ctx.scheduler.runAfter(0, internal.batireEmails.sendNewMessage, { to: order.customer.email, name: clientName, materialTitle: `${order.materialTitle} (demande ${order.pickupReference ?? order.reference})`, body });
    return messageId;
  },
});

export const markThreadRead = mutation({
  args: { clientId: v.string() },
  handler: async (ctx, { clientId }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    const messages = await ctx.db
      .query("btMessages")
      .withIndex("by_client", (q) => q.eq("clientId", clientId))
      .collect();
    for (const message of messages) {
      if (!message.fromStaff && !message.readByStaff) {
        await ctx.db.patch(message._id, { readByStaff: true });
      }
    }
  },
});

/* ─── Import de masse ──────────────────────────────────────────────────────── */

/**
 * Création en lot depuis un tableur.
 *
 * Chaque ligne est validée séparément : un fichier de cent lignes dont trois
 * sont mauvaises doit en importer quatre-vingt-dix-sept, et dire lesquelles
 * ont été écartées — pas échouer en bloc.
 */
export const importMaterials = mutation({
  args: {
    rows: v.array(
      v.object({
        title: v.string(),
        description: v.optional(v.string()),
        category: v.optional(v.string()),
        family: v.optional(v.string()),
        subcategory: v.optional(v.string()),
        condition: v.optional(v.string()),
        unit: v.optional(v.string()),
        quantity: v.optional(v.number()),
        price: v.optional(v.number()),
        brand: v.optional(v.string()),
        material: v.optional(v.string()),
        depot: v.optional(v.string()),
        location: v.optional(v.string()),
        qrReference: v.optional(v.string()),
      }),
    ),
  },
  handler: async (ctx, { rows }) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "create");
    const identity = await requireUser(ctx);
    if (rows.length > 500) throw new ConvexError("500 lignes au maximum par import.");

    const units = ["unité", "m²", "m³", "ml", "kg", "tonne", "palette", "sac", "lot"];
    const now = Date.now();
    const errors: Array<{ line: number; reason: string }> = [];
    let imported = 0;

    for (const [index, row] of rows.entries()) {
      const title = row.title?.trim();
      if (!title) {
        errors.push({ line: index + 2, reason: "Titre manquant" });
        continue;
      }
      const category = BT_CATEGORIES.includes(row.category ?? "")
        ? row.category!
        : BT_CATEGORIES[0];
      const family =
        row.family && btFamilies(category).includes(row.family) ? row.family : undefined;
      const subcategory =
        family && row.subcategory && btSubFamilies(category, family).includes(row.subcategory)
          ? row.subcategory
          : undefined;
      const unit = units.includes(row.unit ?? "") ? row.unit! : "unité";
      const condition = currentCondition(row.condition);

      await ctx.db.insert("btMaterials", {
        title,
        description: row.description?.trim() || title,
        category,
        family,
        subcategory,
        condition: condition as never,
        unit: unit as never,
        quantity: Math.max(0, Number(row.quantity) || 0),
        price: Math.max(0, Number(row.price) || 0),
        priceHt: priceHtOf(Math.max(0, Number(row.price) || 0)),
        brand: row.brand?.trim() || undefined,
        material: row.material?.trim() || undefined,
        depot: row.depot?.trim() || undefined,
        location: row.location?.trim() || undefined,
        qrReference: row.qrReference?.trim().toUpperCase() || undefined,
        photos: [],
        // Un import arrive en brouillon : personne n'a encore vu ces fiches,
        // les publier d'office mettrait en ligne des lignes non relues.
        status: "brouillon",
        published: false,
        createdBy: formatUserName(identity),
        createdAt: now,
        updatedAt: now,
      });
      imported++;
    }
    return { imported, errors };
  },
});

/**
 * Migration ponctuelle : passe les états des fiches et des dons sur les
 * libellés Leboncoin. Interne (lancée à la main), et en simulation par
 * défaut :
 *   npx convex run batire:migrateConditionsToLeboncoin '{}' --prod
 *   npx convex run batire:migrateConditionsToLeboncoin '{"apply": true}' --prod
 * Idempotente : une fiche déjà migrée n'est plus touchée.
 */
export const migrateConditionsToLeboncoin = internalMutation({
  args: { apply: v.optional(v.boolean()) },
  handler: async (ctx, { apply }) => {
    // Une liste plutôt qu'un objet : Convex refuse les clés non ASCII (« é »).
    const changes: Array<{ table: string; from: string; to: string; count: number }> = [];
    const count = (table: string, from: string, to: string) => {
      const entry = changes.find((change) => change.table === table && change.from === from);
      if (entry) entry.count += 1;
      else changes.push({ table, from, to, count: 1 });
    };

    for (const material of await ctx.db.query("btMaterials").collect()) {
      const next = LEGACY_CONDITIONS[material.condition];
      if (!next) continue;
      count("btMaterials", material.condition, next);
      if (apply) await ctx.db.patch(material._id, { condition: next as Doc<"btMaterials">["condition"] });
    }
    for (const donation of await ctx.db.query("btDonations").collect()) {
      const next = donation.condition && LEGACY_CONDITIONS[donation.condition];
      if (!next) continue;
      count("btDonations", donation.condition!, next);
      if (apply) await ctx.db.patch(donation._id, { condition: next as Doc<"btMaterials">["condition"] });
    }
    return { applied: Boolean(apply), changes };
  },
});


async function pickupTracking(ctx: QueryCtx | MutationCtx, order: Doc<"btOrders">) {
  const transfer = await ctx.db.query("mlRequests").withIndex("by_orderId", q => q.eq("orderId", order._id)).first();
  const status = order.status === "annulee" || order.lostAt ? "cancelled" : order.status === "en_attente" ? "payment" : order.collectedAt ? "collected" : order.readyAt && (order.customerNotifiedAt || !order.availableFrom) ? "ready" : transfer?.status === "annulee" ? "incident" : transfer?.status === "receptionnee" ? "preparing" : transfer?.status === "en_transit" ? "transit" : transfer ? (transfer.scheduledDate ? "scheduled" : "waiting") : "preparing";
  return { status, scheduledDate: transfer?.scheduledDate, receivedQuantity: transfer?.receivedQuantity, receivedAt: transfer?.receivedAt };
}

export const pickupOperations = query({
  args: {}, handler: async ctx => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    const orders = await ctx.db.query("btOrders").order("desc").take(300);
    return {
      orders: await Promise.all(orders.filter(o => o.pickupLocation && (["payee", "reservee"].includes(o.status) || (o.status === "en_attente" && o.paymentMethod === "bank_transfer"))).map(async order => {
        const transfer = await ctx.db.query("mlRequests").withIndex("by_orderId", q => q.eq("orderId", order._id)).first();
        const material = await ctx.db.get(order.materialId);
        const source = storageLocationId(order.logisticsSourceDepot ?? material?.depot);
        // Dates des étapes Meslogistic, retrouvées dans le journal de la demande de transit.
        const events = transfer ? await ctx.db.query("mlEvents").withIndex("by_requestId", q => q.eq("requestId", transfer._id)).order("desc").take(100) : [];
        const lastEvent = (test: (message: string) => boolean) => { const found = events.find(event => test(event.message)); return found ? { at: found.createdAt as number | undefined, by: found.actor as string | undefined } : undefined; };
        const shuttle = transfer?.shuttleId ? await ctx.db.get(transfer.shuttleId) : null;
        const firstEvent = events[events.length - 1];
        const pickup = order.pickupLocation === "usine_agile" ? "recyclerie_pays_de_bray" : order.pickupLocation;
        return {
          ...order,
          fulfillment: await pickupTracking(ctx, order),
          /** Lieu de stockage d'origine : sans transfert, le client retire au même endroit. */
          sourceLocation: source,
          sourceLocationName: source ? pickupLocations[source].name : order.logisticsSourceDepot ?? material?.depot,
          pickupLocationName: order.pickupLocation ? pickupLocations[order.pickupLocation].name : undefined,
          /** Le client retire ailleurs que sur le lieu de stockage : un enlèvement est à organiser. */
          relayRequested: Boolean(pickup && source && pickup !== source),
          material: material ? {
            photoUrls: (await Promise.all(material.photos.slice(0, 6).map(photo => ctx.storage.getUrl(photo)))).filter((url): url is string => Boolean(url)),
            description: material.description, category: material.category, family: material.family, subcategory: material.subcategory,
            condition: material.condition, brand: material.brand, modelReference: material.modelReference, material: material.material, color: material.color,
            packaging: material.packaging, lengthCm: material.lengthCm, widthCm: material.widthCm, heightCm: material.heightCm, thicknessMm: material.thicknessMm, weightKg: material.weightKg,
            depot: material.depot, location: material.location, status: material.status,
          } : null,
          transfer: transfer ? { _id: transfer._id, status: transfer.status, origin: transfer.origin, destination: transfer.destination, scheduledDate: transfer.scheduledDate, dueDate: transfer.dueDate, receivedQuantity: transfer.receivedQuantity } : null,
          /** Étapes du transit (date et auteur), pour la checklist de gestion. */
          transitSteps: transfer ? {
            requested: { at: transfer.createdAt, by: firstEvent?.actor as string | undefined },
            // Une étape est faite d'après le statut du transit ; la date vient du journal,
            // quel que soit le flux Meslogistic qui l'a écrit (ancien ou navettes v2).
            // Trajet d'un salarié : la navette n'est assignée qu'une fois le transfert accepté par le conducteur.
            assigned: (transfer.shuttleId && transfer.driverDecision !== "a_confirmer" && transfer.driverDecision !== "proposee") || transfer.status === "en_transit" || transfer.status === "receptionnee" ? lastEvent(message => /^(Ajoutée|Affecté) à la navette/.test(message) || /^Accepté par /.test(message) || message.endsWith("· assign")) ?? { at: undefined, by: undefined } : undefined,
            /** Proposé au conducteur d'un trajet Mes Outils, qui n'a pas encore accepté. */
            awaitingDriver: transfer.shuttleId && transfer.status === "a_preparer" && (transfer.driverDecision === "a_confirmer" || transfer.driverDecision === "proposee") ? shuttle?.driverName ?? "le conducteur" : undefined,
            transit: transfer.status === "en_transit" || transfer.status === "receptionnee" ? lastEvent(message => /^(En transit|Objets en transit)/.test(message) || message.endsWith("· depart")) ?? { at: shuttle?.departedAt, by: undefined } : undefined,
            arrived: transfer.status === "receptionnee" ? lastEvent(message => /^(Livrée|Objets réceptionnés)/.test(message) || message.includes("· receive")) ?? { at: transfer.receivedAt, by: undefined } : undefined,
            shuttleName: shuttle?.name,
          } : null,
        };
      })),
    };
  },
});

export const createPickupShuttle = mutation({
  args: { name: v.string(), scheduledDate: v.string() }, handler: async (ctx, args) => {
    await requireCrmPermission(ctx, "meslogistic:demandes", "update");
    if (!args.name.trim() || args.name.length > 100 || !/^\d{4}-\d{2}-\d{2}$/.test(args.scheduledDate) || !Number.isFinite(Date.parse(args.scheduledDate)) || new Date(args.scheduledDate).toISOString().slice(0, 10) !== args.scheduledDate) throw new ConvexError("Indiquez une navette et une date valides.");
    return await ctx.db.insert("mlShuttles", { ...args, name: args.name.trim(), createdAt: Date.now() });
  },
});

export const updatePickup = mutation({
  args: { orderId: v.id("btOrders"), step: v.union(v.literal("assign"), v.literal("depart"), v.literal("receive"), v.literal("ready"), v.literal("notify"), v.literal("collect")), shuttleId: v.optional(v.id("mlShuttles")), receivedQuantity: v.optional(v.number()), pickupHours: v.optional(v.string()), availableFrom: v.optional(v.string()), expectedTransferUpdatedAt: v.optional(v.number()), wholePurchase: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    if (args.wholePurchase && (args.step === "ready" || args.step === "notify" || args.step === "collect")) {
      await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
      const order = await ctx.db.get(args.orderId);
      if (!order) throw new ConvexError("Retrait indisponible.");
      return await updateWholePurchase(ctx, order, args.step, args);
    }
    await requireCrmPermission(ctx, ["assign", "depart", "receive"].includes(args.step) ? "meslogistic:demandes" : PAGE_DEMANDES, "update");
    const order = await ctx.db.get(args.orderId);
    if (!order || !["payee", "reservee"].includes(order.status) || !order.pickupLocation) throw new ConvexError("Retrait indisponible.");
    const transfer = await ctx.db.query("mlRequests").withIndex("by_orderId", q => q.eq("orderId", order._id)).first();
    const now = Date.now();
    if (order.collectedAt) throw new ConvexError("Ce retrait a déjà été remis.");
    if (order.lostAt) throw new ConvexError("Cette demande est marquée perdue.");
    if (["assign", "depart", "receive"].includes(args.step)) {
      if (!transfer || order.readyAt || transfer.updatedAt !== args.expectedTransferUpdatedAt) throw new ConvexError("Le transfert a changé. Actualisez la fiche.");
      const patch: Partial<Doc<"mlRequests">> = { updatedAt: Math.max(now, transfer.updatedAt + 1) };
      if (args.step === "assign") {
        if (transfer.status !== "a_preparer" || !args.shuttleId) throw new ConvexError("Affectation impossible.");
        const shuttle = await ctx.db.get(args.shuttleId);
        if (!shuttle) throw new ConvexError("Navette introuvable.");
        Object.assign(patch, { shuttleId: shuttle._id, scheduledDate: shuttle.scheduledDate });
      } else if (args.step === "depart") {
        if (transfer.status !== "a_preparer" || !transfer.shuttleId) throw new ConvexError("Affectez une navette avant le départ.");
        Object.assign(patch, { status: "en_transit", prepared: true });
      } else {
        const quantity = args.receivedQuantity;
        if (transfer.status !== "en_transit" || quantity === undefined || !Number.isFinite(quantity) || quantity < (transfer.receivedQuantity ?? 0) || quantity > transfer.quantity) throw new ConvexError("Quantité reçue invalide (total cumulé attendu).");
        Object.assign(patch, { receivedQuantity: quantity, receivedAt: now, status: quantity === transfer.quantity ? "receptionnee" : "en_transit" });
      }
      await ctx.db.patch(transfer._id, patch);
      const actor = await requireUser(ctx);
      await ctx.db.insert("mlEvents", { requestId: transfer._id, actor: actor.name ?? actor.subject, message: `Retrait ${order.pickupReference ?? order.reference} · ${args.step}${args.step === "receive" ? ` · ${args.receivedQuantity}/${transfer.quantity} reçus` : ""}`, createdAt: now });
    } else if (args.step === "ready") {
      // « Disponible » enregistre seulement la date : le client est prévenu à part (étape « notify »).
      if (transfer && transfer.status !== "receptionnee") throw new ConvexError("Réceptionnez la totalité du lot avant de le déclarer prêt.");
      if (!args.availableFrom || !/^\d{4}-\d{2}-\d{2}$/.test(args.availableFrom) || !Number.isFinite(Date.parse(args.availableFrom)) || new Date(args.availableFrom).toISOString().slice(0, 10) !== args.availableFrom) throw new ConvexError("Indiquez la date de disponibilité.");
      if (order.readyAt && order.availableFrom === args.availableFrom) return;
      await ctx.db.patch(order._id, { readyAt: order.readyAt ?? now, availableFrom: args.availableFrom });
    } else if (args.step === "notify") {
      if (!order.readyAt || !order.availableFrom) throw new ConvexError("Indiquez d’abord la date de disponibilité.");
      const hours = args.pickupHours?.trim() ?? "";
      if (!hours || hours.length > 500) throw new ConvexError("Indiquez les horaires d’ouverture du lieu de retrait.");
      const date = new Date(`${order.availableFrom}T12:00:00`).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Paris" });
      await ctx.db.patch(order._id, { pickupHours: hours, customerNotifiedAt: now });
      await ctx.scheduler.runAfter(0, internal.batireEmails.sendPickupReady, { to: order.customer.email, reference: order.pickupReference ?? order.reference, title: order.materialTitle, quantity: order.quantity, unit: order.unit, location: pickupLocations[order.pickupLocation], hours, availableFrom: date });
    } else {
      if (!order.readyAt) throw new ConvexError("Confirmez d’abord que le lot est prêt.");
      if ((order.paymentMethod === "cash" || order.paymentMethod === "bank_transfer") && order.status !== "payee") throw new ConvexError("Enregistrez le paiement avant la remise.");
      await ctx.db.patch(order._id, { collectedAt: now });
      // Demande gagnée : le client est invité à donner son avis (une fois par commande).
      const siblings = order.purchaseReference ? await ctx.db.query("btOrders").withIndex("by_purchaseReference", q => q.eq("purchaseReference", order.purchaseReference)).collect() : [order];
      if (!siblings.some(row => row.satisfactionSentAt)) {
        await ctx.db.patch(order._id, { satisfactionSentAt: now });
        await ctx.scheduler.runAfter(60 * 60_000, internal.batireEmails.sendSatisfactionRequest, { to: order.customer.email, firstName: order.customer.firstName, reference: order.purchaseReference ?? order.pickupReference ?? order.reference });
      }
    }
  },
});

/**
 * Étape appliquée à toute la commande (même panier, même lieu de retrait) :
 * les demandes qui ne remplissent pas encore la condition de l'étape restent
 * à traiter une par une. Un seul e-mail « disponible » liste tous les articles.
 */
async function updateWholePurchase(ctx: MutationCtx, order: Doc<"btOrders">, step: "ready" | "notify" | "collect", args: { availableFrom?: string; pickupHours?: string }) {
  const open = (row: Doc<"btOrders">) => ["payee", "reservee"].includes(row.status) && !row.collectedAt && !row.lostAt && row.pickupLocation === order.pickupLocation;
  const rows = (await purchaseSiblings(ctx, order)).filter(open);
  if (!rows.some(row => row._id === order._id)) throw new ConvexError("Retrait indisponible.");
  const now = Date.now();
  if (step === "ready") {
    if (!args.availableFrom || !/^\d{4}-\d{2}-\d{2}$/.test(args.availableFrom) || !Number.isFinite(Date.parse(args.availableFrom)) || new Date(args.availableFrom).toISOString().slice(0, 10) !== args.availableFrom) throw new ConvexError("Indiquez la date de disponibilité.");
    let done = 0;
    for (const row of rows) {
      const transfer = await ctx.db.query("mlRequests").withIndex("by_orderId", q => q.eq("orderId", row._id)).first();
      if (transfer && transfer.status !== "receptionnee") continue;
      await ctx.db.patch(row._id, { readyAt: row.readyAt ?? now, availableFrom: args.availableFrom });
      done += 1;
    }
    if (!done) throw new ConvexError("Réceptionnez la totalité du lot avant de le déclarer prêt.");
    return { done, skipped: rows.length - done };
  }
  if (step === "notify") {
    const ready = rows.filter(row => row.readyAt && row.availableFrom);
    if (!ready.length) throw new ConvexError("Indiquez d’abord la date de disponibilité.");
    const hours = args.pickupHours?.trim() ?? "";
    if (!hours || hours.length > 500) throw new ConvexError("Indiquez les horaires d’ouverture du lieu de retrait.");
    const latest = ready.map(row => row.availableFrom!).sort().at(-1)!;
    const date = new Date(`${latest}T12:00:00`).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Paris" });
    for (const row of ready) await ctx.db.patch(row._id, { pickupHours: hours, customerNotifiedAt: now });
    await ctx.scheduler.runAfter(0, internal.batireEmails.sendPickupReady, {
      to: order.customer.email, reference: ready.length > 1 ? order.purchaseReference ?? order.reference : order.pickupReference ?? order.reference,
      title: order.materialTitle, quantity: order.quantity, unit: order.unit, location: pickupLocations[order.pickupLocation!], hours, availableFrom: date,
      lines: ready.map(row => `${row.quantity} ${row.unit} · ${row.materialTitle}`),
    });
    return { done: ready.length, skipped: rows.length - ready.length };
  }
  const collectable = rows.filter(row => row.readyAt && !((row.paymentMethod === "cash" || row.paymentMethod === "bank_transfer") && row.status !== "payee"));
  if (!collectable.length) throw new ConvexError("Confirmez d’abord que le lot est prêt et que le paiement est enregistré.");
  for (const row of collectable) await ctx.db.patch(row._id, { collectedAt: now });
  const siblings = await purchaseSiblings(ctx, order);
  if (!siblings.some(row => row.satisfactionSentAt)) {
    await ctx.db.patch(order._id, { satisfactionSentAt: now });
    await ctx.scheduler.runAfter(60 * 60_000, internal.batireEmails.sendSatisfactionRequest, { to: order.customer.email, firstName: order.customer.firstName, reference: order.purchaseReference ?? order.pickupReference ?? order.reference });
  }
  return { done: collectable.length, skipped: rows.length - collectable.length };
}

/**
 * Demande perdue : elle quitte les demandes en cours. Un transit pas encore
 * parti est annulé dans Meslogistic ; une commande réglée peut rendre sa
 * quantité au stock (une réservation n'a jamais décompté le stock).
 */
export const markPickupLost = mutation({
  args: { orderId: v.id("btOrders"), reason: v.string(), restock: v.boolean() },
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const actor = await requireUser(ctx);
    const reason = args.reason.trim();
    if (!reason || reason.length > 500) throw new ConvexError("Indiquez la raison (500 caractères maximum).");
    const order = await ctx.db.get(args.orderId);
    if (!order) throw new ConvexError("Demande introuvable.");
    if (order.collectedAt) throw new ConvexError("Ce retrait a déjà été remis au client.");
    if (order.lostAt) return;
    const now = Date.now();
    await ctx.db.patch(order._id, { lostAt: now, lostReason: reason });
    const transfer = await ctx.db.query("mlRequests").withIndex("by_orderId", q => q.eq("orderId", order._id)).first();
    if (transfer && transfer.status === "a_preparer") {
      await ctx.db.patch(transfer._id, { status: "annulee", updatedAt: Math.max(now, transfer.updatedAt + 1) });
      await ctx.db.insert("mlEvents", { requestId: transfer._id, actor: actor.name ?? actor.subject, message: `Demande Bâtire ${order.pickupReference ?? order.reference} perdue · ${reason}`, createdAt: now });
    }
    if (order.status === "payee" ? args.restock : order.stockDeducted) {
      const material = await ctx.db.get(order.materialId);
      if (material) await ctx.db.patch(material._id, { quantity: material.quantity + order.quantity, status: material.status === "vendu" ? "disponible" : material.status, updatedAt: now });
    }
  },
});

/**
 * Retrait prévu sur le lieu de stockage → demande d'enlèvement vers un autre
 * lieu : le retrait change de destination et une navette Meslogistic est créée
 * avec son échéance (date à laquelle le lot doit être arrivé).
 */
export const requestPickupTransfer = mutation({
  args: { orderId: v.id("btOrders"), destination: v.optional(pickupLocationValidator), dueDate: v.string() },
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const actor = await requireUser(ctx);
    const order = await ctx.db.get(args.orderId);
    if (!order || !["payee", "reservee"].includes(order.status) || !order.pickupLocation) throw new ConvexError("Retrait indisponible.");
    if (order.readyAt || order.collectedAt) throw new ConvexError("Ce retrait est déjà disponible ou remis au client.");
    if (await ctx.db.query("mlRequests").withIndex("by_orderId", q => q.eq("orderId", order._id)).first()) throw new ConvexError("Un transit existe déjà pour ce retrait.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(args.dueDate) || !Number.isFinite(Date.parse(args.dueDate)) || new Date(args.dueDate).toISOString().slice(0, 10) !== args.dueDate) throw new ConvexError("Choisissez une échéance valide.");
    const material = await ctx.db.get(order.materialId);
    const source = storageLocationId(order.logisticsSourceDepot ?? material?.depot);
    if (!source) throw new ConvexError("Le lieu de stockage du matériau doit être confirmé avant le transit.");
    const requested = args.destination ?? order.pickupLocation;
    const destination = requested === "usine_agile" ? "recyclerie_pays_de_bray" : requested;
    if (destination === source) throw new ConvexError("Choisissez un lieu différent du lieu de stockage.");
    await ctx.db.patch(order._id, { pickupLocation: destination, logisticsSourceDepot: order.logisticsSourceDepot ?? material?.depot });
    const transferId = await ensureOrderTransport(ctx, order._id, { dueDate: args.dueDate, actor: actor.name ?? actor.subject });
    if (!transferId) throw new ConvexError("Le transit n’a pas pu être créé.");
    return transferId;
  },
});

/** Coordonnées du client d'une demande Bâtire (onglet Client du CRM). */
export const updateOrderCustomer = mutation({
  args: { orderId: v.id("btOrders"), customer: v.object({ firstName: v.string(), lastName: v.string(), email: v.string(), phone: v.optional(v.string()), company: v.optional(v.string()) }) },
  handler: async (ctx, { orderId, customer }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const order = await ctx.db.get(orderId);
    if (!order) throw new ConvexError("Demande introuvable.");
    const clean = (value?: string) => value?.trim() || undefined;
    const email = customer.email.trim().toLowerCase();
    if (!customer.firstName.trim() && !customer.lastName.trim()) throw new ConvexError("Indiquez le nom du client.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ConvexError("Adresse email invalide.");
    if ([customer.firstName, customer.lastName, customer.email, customer.phone ?? "", customer.company ?? ""].some(value => value.length > 200)) throw new ConvexError("Valeur trop longue.");
    await ctx.db.patch(orderId, { customer: { firstName: customer.firstName.trim(), lastName: customer.lastName.trim(), email, phone: clean(customer.phone), company: clean(customer.company) } });
  },
});

export const orderForRefund = internalQuery({
  args: { orderId: v.id("btOrders") },
  handler: async (ctx, { orderId }) => {
    const order = await ctx.db.get(orderId);
    if (!order) return null;
    const material = await ctx.db.get(order.materialId);
    return { order, category: material?.category ?? "" };
  },
});

/**
 * Remboursement enregistré : la demande passe « perdue », le lot revient en
 * stock et un enlèvement Meslogistic pas encore parti est annulé.
 */
export const markOrderRefunded = internalMutation({
  args: {
    orderId: v.id("btOrders"), stripeRefundId: v.optional(v.string()), refundedAmountCents: v.number(), refundedBy: v.optional(v.string()),
    refundMethod: v.optional(v.union(v.literal("card"), v.literal("cash"), v.literal("bank_transfer"))), refundReason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const order = await ctx.db.get(args.orderId);
    if (!order) throw new ConvexError("Demande introuvable.");
    if (order.refundedAt) throw new ConvexError("Cette demande a déjà été remboursée.");
    const now = Date.now();
    await ctx.db.patch(order._id, { stripeRefundId: args.stripeRefundId, refundedAt: now, refundedAmountCents: args.refundedAmountCents, refundedBy: args.refundedBy, refundMethod: args.refundMethod, refundReason: args.refundReason, ...(order.lostAt || order.collectedAt ? {} : { lostAt: now, lostReason: "Remboursée" }) });
    // Avoir Stripe sur la facture de la demande (la facture reste juste comptablement).
    await ctx.scheduler.runAfter(0, internal.batireStripeInvoices.creditOrderInvoice, { orderId: order._id });
    // Le client est prévenu : le motif saisi dans le CRM figure dans l'e-mail.
    await ctx.scheduler.runAfter(0, internal.batireEmails.sendRefundNotice, {
      to: order.customer.email, firstName: order.customer.firstName, reference: order.pickupReference ?? order.purchaseReference ?? order.reference,
      title: order.materialTitle, amountCents: args.refundedAmountCents, method: args.refundMethod ?? "card", reason: args.refundReason,
    });
    if (order.collectedAt) return;
    if (!order.lostAt) {
      const material = await ctx.db.get(order.materialId);
      if (material) await ctx.db.patch(material._id, { quantity: material.quantity + order.quantity, status: material.status === "vendu" ? "disponible" : material.status, updatedAt: now });
    }
    const transfer = await ctx.db.query("mlRequests").withIndex("by_orderId", q => q.eq("orderId", order._id)).first();
    if (transfer && transfer.status === "a_preparer") {
      await ctx.db.patch(transfer._id, { status: "annulee", updatedAt: Math.max(now, transfer.updatedAt + 1) });
      await ctx.db.insert("mlEvents", { requestId: transfer._id, actor: args.refundedBy ?? "Bâtire", message: `Demande Bâtire ${order.pickupReference ?? order.reference} remboursée`, createdAt: now });
    }
  },
});

/**
 * Rembourse le montant de cette demande depuis le CRM.
 *  - carte : remboursement Stripe sur la carte du client. Une commande panier
 *    partage un seul paiement : on ne rend que la part de la demande. On
 *    essaie la clé du compte vendeur, puis l'autre compte.
 *  - espèces / virement : l'argent est rendu hors Stripe ; on l'enregistre.
 * Dans tous les cas un avoir Stripe est émis sur la facture de la demande.
 * Lot pas encore remis : il revient en stock. Lot déjà remis : retour client,
 * le stock n'est pas touché.
 */
export const refundOrder = action({
  args: { orderId: v.id("btOrders"), reason: v.optional(v.string()) },
  handler: async (ctx, { orderId, reason }): Promise<{ refundId: string | null; amountCents: number }> => {
    const access = await ctx.runQuery(api.permissions.myAccess, {});
    if (!accessAllows(access, PAGE_DEMANDES, "update")) throw new ConvexError("Accès CRM insuffisant.");
    const details = await ctx.runQuery(internal.batire.orderForRefund, { orderId });
    if (!details) throw new ConvexError("Demande introuvable.");
    const { order, category } = details;
    if (order.stripeRefundId || order.refundedAt) throw new ConvexError("Cette demande a déjà été remboursée.");
    if (order.status !== "payee") throw new ConvexError("Demande non réglée : il n'y a rien à rembourser.");
    if (order.amountCents <= 0) throw new ConvexError("Demande gratuite (code promo) : il n'y a rien à rembourser.");
    const refundReason = reason?.trim().slice(0, 300) || undefined;
    const method = order.paymentMethod ?? "card";
    if (method !== "card") {
      await ctx.runMutation(internal.batire.markOrderRefunded, { orderId, refundedAmountCents: order.amountCents, refundedBy: access.email ?? undefined, refundMethod: method, refundReason });
      return { refundId: null, amountCents: order.amountCents };
    }
    if (!order.stripePaymentIntentId) throw new ConvexError("Paiement carte sans référence Stripe : remboursement impossible depuis le CRM.");
    const keys: string[] = [];
    try { keys.push(stripeKeyForCategory(category)); } catch { /* clé absente : on tente l'autre compte */ }
    for (const key of [env.RECYCAPP_STRIPE_SECRET_KEY, env.BENNESPRO_STRIPE_SECRET_KEY]) if (key && !keys.includes(key)) keys.push(key);
    let refund: { id: string; amount: number } | null = null;
    let lastError = "";
    for (const secretKey of keys) {
      try {
        refund = await stripeRequest<{ id: string; amount: number }>("refunds", secretKey, {
          payment_intent: order.stripePaymentIntentId,
          amount: String(order.amountCents),
          "metadata[orderId]": String(order._id),
          "metadata[source]": "batire-crm-remboursement",
          ...(refundReason ? { "metadata[motif]": refundReason } : {}),
        });
        break;
      } catch (error) {
        lastError = error instanceof Error ? error.message : "Erreur Stripe.";
        if (!/no such payment_intent/i.test(lastError)) break;
      }
    }
    if (!refund) throw new ConvexError(lastError || "Stripe a refusé le remboursement.");
    await ctx.runMutation(internal.batire.markOrderRefunded, { orderId, stripeRefundId: refund.id, refundedAmountCents: refund.amount, refundedBy: access.email ?? undefined, refundMethod: "card", refundReason });
    return { refundId: refund.id, amountCents: refund.amount };
  },
});


/* ------------------------------------------------------------------ */
/* Devis Stripe (onglet Devis des demandes Bâtire)                     */
/* ------------------------------------------------------------------ */

const quoteLine = v.object({ label: v.string(), quantity: v.number(), unitAmountCents: v.number() });

export function stripeKeyForProvider(provider: "recycapp" | "bennespro") {
  const key = provider === "recycapp" ? env.RECYCAPP_STRIPE_SECRET_KEY : env.BENNESPRO_STRIPE_SECRET_KEY;
  if (!key) throw new ConvexError("La clé Stripe de ce compte n'est pas configurée côté Convex.");
  return key;
}

async function requireDemandesAction(ctx: { runQuery: (...args: any[]) => Promise<any> }) {
  const access = await ctx.runQuery(api.permissions.myAccess, {});
  if (!accessAllows(access, PAGE_DEMANDES, "update")) throw new ConvexError("Accès CRM insuffisant.");
  return access as { email?: string | null };
}

/** Devis d'une demande, du plus récent au plus ancien, avec le lien du PDF. */
export const orderQuotes = query({
  args: { orderId: v.id("btOrders") },
  handler: async (ctx, { orderId }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    const quotes = await ctx.db.query("btQuotes").withIndex("by_orderId", q => q.eq("orderId", orderId)).order("desc").collect();
    return await Promise.all(quotes.map(async quote => ({ ...quote, pdfUrl: quote.pdfStorageId ? await ctx.storage.getUrl(quote.pdfStorageId) : null })));
  },
});

export const quoteContext = internalQuery({
  args: { orderId: v.id("btOrders") },
  handler: async (ctx, { orderId }) => {
    const order = await ctx.db.get(orderId);
    if (!order) return null;
    const material = await ctx.db.get(order.materialId);
    const previous = await ctx.db.query("btQuotes").withIndex("by_orderId", q => q.eq("orderId", orderId)).order("desc").first();
    return { order, category: material?.category ?? "", previousCustomerId: previous?.stripeCustomerId, previousProvider: previous?.provider };
  },
});

export const quoteById = internalQuery({
  args: { quoteId: v.id("btQuotes") },
  handler: async (ctx, { quoteId }) => await ctx.db.get(quoteId),
});

export const insertQuote = internalMutation({
  args: {
    orderId: v.id("btOrders"), provider: v.union(v.literal("recycapp"), v.literal("bennespro")), lines: v.array(quoteLine), totalCents: v.number(),
    note: v.optional(v.string()), expiresAt: v.number(), stripeCustomerId: v.string(), stripeQuoteId: v.string(), quoteNumber: v.optional(v.string()),
    pdfStorageId: v.optional(v.id("_storage")), createdBy: v.optional(v.string()),
  },
  handler: async (ctx, args) => await ctx.db.insert("btQuotes", { ...args, status: "ouvert", createdAt: Date.now() }),
});

export const patchQuote = internalMutation({
  args: {
    quoteId: v.id("btQuotes"),
    patch: v.object({
      status: v.optional(v.union(v.literal("ouvert"), v.literal("accepte"), v.literal("annule"))),
      acceptedAt: v.optional(v.number()), canceledAt: v.optional(v.number()),
      stripeInvoiceId: v.optional(v.string()), invoiceNumber: v.optional(v.string()), invoiceStatus: v.optional(v.string()),
      invoiceUrl: v.optional(v.string()), invoicePdfUrl: v.optional(v.string()), invoiceSentAt: v.optional(v.number()), invoicePaidAt: v.optional(v.number()),
    }),
  },
  handler: async (ctx, { quoteId, patch }) => { await ctx.db.patch(quoteId, patch); },
});

type StripeQuote = { id: string; number?: string | null; status: string; invoice?: string | { id: string } | null; amount_total?: number };
type StripeInvoice = { id: string; number?: string | null; status?: string | null; hosted_invoice_url?: string | null; invoice_pdf?: string | null; status_transitions?: { paid_at?: number | null } };

function invoicePatch(invoice: StripeInvoice) {
  return {
    stripeInvoiceId: invoice.id,
    invoiceNumber: invoice.number ?? undefined,
    invoiceStatus: invoice.status ?? undefined,
    invoiceUrl: invoice.hosted_invoice_url ?? undefined,
    invoicePdfUrl: invoice.invoice_pdf ?? undefined,
    invoicePaidAt: invoice.status_transitions?.paid_at ? invoice.status_transitions.paid_at * 1000 : undefined,
  };
}

/**
 * Génère un devis Stripe : client Stripe (retrouvé par email), un produit
 * par ligne, devis finalisé (numéroté) et PDF officiel gardé dans Convex.
 * Facturation « envoi de facture » : à l'acceptation, Stripe crée une
 * facture à régler sous `daysUntilDue` jours.
 */
export const createQuote = action({
  args: { orderId: v.id("btOrders"), lines: v.array(quoteLine), note: v.optional(v.string()), validityDays: v.number(), daysUntilDue: v.number() },
  handler: async (ctx, args): Promise<Id<"btQuotes">> => {
    const access = await requireDemandesAction(ctx);
    const details = await ctx.runQuery(internal.batire.quoteContext, { orderId: args.orderId });
    if (!details) throw new ConvexError("Demande introuvable.");
    const lines = args.lines.map(line => ({ label: line.label.trim(), quantity: line.quantity, unitAmountCents: Math.round(line.unitAmountCents) }));
    if (lines.length === 0 || lines.length > 20) throw new ConvexError("Le devis doit compter entre 1 et 20 lignes.");
    for (const line of lines) {
      if (!line.label || line.label.length > 250) throw new ConvexError("Chaque ligne doit avoir un libellé (250 caractères max).");
      if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 100000) throw new ConvexError("Quantité invalide (nombre entier ≥ 1).");
      if (line.unitAmountCents < 0 || line.unitAmountCents > 100_000_000) throw new ConvexError("Prix unitaire invalide.");
    }
    const totalCents = lines.reduce((sum, line) => sum + line.quantity * line.unitAmountCents, 0);
    if (totalCents <= 0) throw new ConvexError("Le total du devis doit être supérieur à 0 €.");
    const validityDays = Math.min(365, Math.max(1, Math.round(args.validityDays)));
    const daysUntilDue = Math.min(365, Math.max(0, Math.round(args.daysUntilDue)));
    const note = args.note?.trim().slice(0, 500) || undefined;

    const { order, category } = details;
    const provider = details.previousProvider ?? stripeProviderForCategory(category);
    const secretKey = stripeKeyForProvider(provider);
    const customerName = [order.customer.firstName, order.customer.lastName].filter(Boolean).join(" ").trim();

    let customerId = details.previousCustomerId as string | undefined;
    if (!customerId) {
      const found = await stripeRequest<{ data: { id: string }[] }>(`customers?limit=1&email=${encodeURIComponent(order.customer.email)}`, secretKey);
      customerId = found.data[0]?.id;
    }
    if (!customerId) {
      const created = await stripeRequest<{ id: string }>("customers", secretKey, {
        email: order.customer.email,
        name: order.customer.company || customerName || order.customer.email,
        ...(order.customer.phone ? { phone: order.customer.phone } : {}),
        "metadata[source]": "batire-crm",
      });
      customerId = created.id;
    }

    const body: Record<string, string> = {
      customer: customerId,
      collection_method: "send_invoice",
      "invoice_settings[days_until_due]": String(daysUntilDue),
      expires_at: String(Math.floor(Date.now() / 1000) + validityDays * 86400),
      description: `Demande Bâtire #${order.pickupReference ?? order.reference}`,
      "metadata[orderId]": String(order._id),
      "metadata[source]": "batire-crm-devis",
    };
    if (note) body.footer = note;
    for (const [index, line] of lines.entries()) {
      const product = await stripeRequest<{ id: string }>("products", secretKey, { name: line.label, "metadata[source]": "batire-crm-devis" });
      body[`line_items[${index}][quantity]`] = String(line.quantity);
      body[`line_items[${index}][price_data][currency]`] = "eur";
      body[`line_items[${index}][price_data][product]`] = product.id;
      body[`line_items[${index}][price_data][unit_amount]`] = String(line.unitAmountCents);
    }
    withVat(body, await vatTaxRate(secretKey));
    const draft = await stripeRequest<StripeQuote>("quotes", secretKey, body);
    const quote = await stripeRequest<StripeQuote>(`quotes/${draft.id}/finalize`, secretKey, {});

    let pdfStorageId: Id<"_storage"> | undefined;
    try {
      const response = await fetch(`https://files.stripe.com/v1/quotes/${quote.id}/pdf`, { headers: { Authorization: `Bearer ${secretKey}` } });
      if (response.ok) pdfStorageId = await ctx.storage.store(new Blob([await response.arrayBuffer()], { type: "application/pdf" }));
    } catch { /* PDF indisponible : le devis reste valable chez Stripe */ }

    return await ctx.runMutation(internal.batire.insertQuote, {
      orderId: order._id, provider, lines, totalCents, note, expiresAt: Date.now() + validityDays * 86400_000,
      stripeCustomerId: customerId, stripeQuoteId: quote.id, quoteNumber: quote.number ?? undefined, pdfStorageId, createdBy: access.email ?? undefined,
    });
  },
});

/**
 * Devis accepté par le client → Stripe le convertit en facture, que l'on
 * finalise (numéro + PDF) et, si demandé, que Stripe envoie par email.
 */
export const acceptQuote = action({
  args: { quoteId: v.id("btQuotes"), sendInvoice: v.boolean() },
  handler: async (ctx, { quoteId, sendInvoice }) => {
    await requireDemandesAction(ctx);
    const row = await ctx.runQuery(internal.batire.quoteById, { quoteId });
    if (!row) throw new ConvexError("Devis introuvable.");
    if (row.status !== "ouvert") throw new ConvexError("Ce devis n'est plus ouvert.");
    if (row.expiresAt < Date.now()) throw new ConvexError("Ce devis a expiré : générez-en un nouveau.");
    const secretKey = stripeKeyForProvider(row.provider);
    const accepted = await stripeRequest<StripeQuote>(`quotes/${row.stripeQuoteId}/accept`, secretKey, {});
    const invoiceId = typeof accepted.invoice === "string" ? accepted.invoice : accepted.invoice?.id;
    const now = Date.now();
    if (!invoiceId) {
      await ctx.runMutation(internal.batire.patchQuote, { quoteId, patch: { status: "accepte", acceptedAt: now } });
      throw new ConvexError("Devis accepté, mais Stripe n'a pas créé de facture.");
    }
    let invoice = await stripeRequest<StripeInvoice>(`invoices/${invoiceId}/finalize`, secretKey, { auto_advance: "false" });
    let sentAt: number | undefined;
    if (sendInvoice) { invoice = await stripeRequest<StripeInvoice>(`invoices/${invoiceId}/send`, secretKey, {}); sentAt = Date.now(); }
    await ctx.runMutation(internal.batire.patchQuote, { quoteId, patch: { status: "accepte", acceptedAt: now, ...invoicePatch(invoice), invoiceSentAt: sentAt } });
  },
});

export const cancelQuote = action({
  args: { quoteId: v.id("btQuotes") },
  handler: async (ctx, { quoteId }) => {
    await requireDemandesAction(ctx);
    const row = await ctx.runQuery(internal.batire.quoteById, { quoteId });
    if (!row) throw new ConvexError("Devis introuvable.");
    if (row.status !== "ouvert") throw new ConvexError("Seul un devis ouvert peut être annulé.");
    try { await stripeRequest(`quotes/${row.stripeQuoteId}/cancel`, stripeKeyForProvider(row.provider), {}); }
    catch (error) { if (!/canceled|expired/i.test(error instanceof Error ? error.message : "")) throw error; }
    await ctx.runMutation(internal.batire.patchQuote, { quoteId, patch: { status: "annule", canceledAt: Date.now() } });
  },
});

/** Facture du devis : envoi par email, encaissement hors Stripe, ou relecture du statut. */
export const quoteInvoiceAction = action({
  args: { quoteId: v.id("btQuotes"), action: v.union(v.literal("send"), v.literal("markPaid"), v.literal("refresh")) },
  handler: async (ctx, args) => {
    await requireDemandesAction(ctx);
    const row = await ctx.runQuery(internal.batire.quoteById, { quoteId: args.quoteId });
    if (!row?.stripeInvoiceId) throw new ConvexError("Aucune facture pour ce devis.");
    const secretKey = stripeKeyForProvider(row.provider);
    const path = `invoices/${row.stripeInvoiceId}`;
    const invoice = args.action === "send" ? await stripeRequest<StripeInvoice>(`${path}/send`, secretKey, {})
      : args.action === "markPaid" ? await stripeRequest<StripeInvoice>(`${path}/pay`, secretKey, { paid_out_of_band: "true" })
      : await stripeRequest<StripeInvoice>(path, secretKey);
    await ctx.runMutation(internal.batire.patchQuote, { quoteId: args.quoteId, patch: { ...invoicePatch(invoice), ...(args.action === "send" ? { invoiceSentAt: Date.now() } : {}), ...(args.action === "markPaid" && !invoice.status_transitions?.paid_at ? { invoicePaidAt: Date.now() } : {}) } });
  },
});


export const purchaseReferenceOf = internalQuery({
  args: { orderId: v.id("btOrders") },
  handler: async (ctx, { orderId }) => { const order = await ctx.db.get(orderId); return order?.purchaseReference ?? order?.reference ?? ""; },
});

/* ------------------------------------------------------------------ */
/* Codes promo                                                          */
/* ------------------------------------------------------------------ */

const PROMO_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const normalizeCode = (code: string) => code.trim().toUpperCase().replace(/\s+/g, "");

function promoProblem(promo: Doc<"btPromoCodes"> | null, now = Date.now()) {
  if (!promo) return "Ce code promo n’existe pas.";
  if (promo.canceledAt) return "Ce code promo a été annulé.";
  if (promo.usedAt) return "Ce code promo a déjà été utilisé.";
  if (promo.expiresAt && promo.expiresAt < now) return "Ce code promo a expiré.";
  return null;
}

/** Remise sur les articles (hors frais de transfert), répartie au prorata des lignes. */
function promoDiscounts(promo: Pick<Doc<"btPromoCodes">, "kind" | "value">, orders: Array<{ orderId: Id<"btOrders">; amountCents: number; pickupFeeCents: number }>) {
  const goods = orders.map(order => Math.max(0, order.amountCents - order.pickupFeeCents));
  const goodsTotal = goods.reduce((sum, value) => sum + value, 0);
  const total = Math.min(goodsTotal, promo.kind === "percent" ? Math.round(goodsTotal * promo.value / 100) : promo.value);
  const result = new Map<Id<"btOrders">, number>();
  let left = total;
  orders.forEach((order, index) => {
    const share = index === orders.length - 1 ? left : Math.min(left, goodsTotal ? Math.round(total * goods[index]! / goodsTotal) : 0);
    result.set(order.orderId, share);
    left -= share;
  });
  return result;
}

/** Applique un code promo à des demandes qui viennent d'être créées, et le consomme. */
async function applyPromoCode(ctx: MutationCtx, rawCode: string, orders: Array<{ orderId: Id<"btOrders">; amountCents: number; pickupFeeCents: number }>, reference: string) {
  const code = normalizeCode(rawCode);
  const promo = await ctx.db.query("btPromoCodes").withIndex("by_code", q => q.eq("code", code)).unique();
  const problem = promoProblem(promo);
  if (problem || !promo) throw new ConvexError(problem ?? "Code promo invalide.");
  const discounts = promoDiscounts(promo, orders);
  let used = 0;
  for (const order of orders) {
    const discount = discounts.get(order.orderId) ?? 0;
    if (discount <= 0) continue;
    used += discount;
    await ctx.db.patch(order.orderId, { amountCents: order.amountCents - discount, discountCents: discount, promoCode: code });
  }
  await ctx.db.patch(promo._id, { usedAt: Date.now(), usedOrderIds: orders.map(order => order.orderId), usedReference: reference, usedDiscountCents: used });
  return discounts;
}

/** Vérification au panier : le client voit sa remise avant de payer. */
export const checkPromoCode = query({
  args: { code: v.string() },
  handler: async (ctx, { code }) => {
    const normalized = normalizeCode(code);
    if (!normalized || normalized.length > 40) return { ok: false as const, message: "Saisissez un code promo." };
    const promo = await ctx.db.query("btPromoCodes").withIndex("by_code", q => q.eq("code", normalized)).unique();
    const problem = promoProblem(promo);
    if (problem || !promo) return { ok: false as const, message: problem ?? "Code promo invalide." };
    return { ok: true as const, code: promo.code, kind: promo.kind, value: promo.value };
  },
});

/** Codes promo émis depuis une demande (onglet Code promo du CRM). */
export const orderPromoCodes = query({
  args: { orderId: v.id("btOrders") },
  handler: async (ctx, { orderId }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    const codes = await ctx.db.query("btPromoCodes").withIndex("by_sourceOrderId", q => q.eq("sourceOrderId", orderId)).order("desc").collect();
    return await Promise.all(codes.map(async promo => {
      const usedOrders = await Promise.all((promo.usedOrderIds ?? []).map(id => ctx.db.get(id)));
      // Panier abandonné avant paiement : le code peut être rendu au client.
      const releasable = Boolean(promo.usedAt) && usedOrders.every(order => !order || order.status === "en_attente" || order.status === "annulee");
      return { ...promo, releasable };
    }));
  },
});

/**
 * Crée un code promo, depuis une demande (le client de la demande le reçoit)
 * ou depuis la page Codes promo (email facultatif).
 */
export const createPromoCode = mutation({
  args: { orderId: v.optional(v.id("btOrders")), customerEmail: v.optional(v.string()), kind: v.union(v.literal("amount"), v.literal("percent")), value: v.number(), reason: v.optional(v.string()), validityDays: v.optional(v.number()), sendEmail: v.boolean() },
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const actor = await requireUser(ctx);
    const order = args.orderId ? await ctx.db.get(args.orderId) : null;
    if (args.orderId && !order) throw new ConvexError("Demande introuvable.");
    const customerEmail = order?.customer.email ?? (args.customerEmail?.trim().toLowerCase() || undefined);
    if (customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) throw new ConvexError("Adresse email invalide.");
    if (args.sendEmail && !customerEmail) throw new ConvexError("Indiquez l’email du client pour lui envoyer le code.");
    const value = Math.round(args.value);
    if (args.kind === "percent" ? !(value >= 1 && value <= 100) : !(value >= 1 && value <= 10_000_00)) throw new ConvexError(args.kind === "percent" ? "Pourcentage entre 1 et 100." : "Montant invalide.");
    const reason = args.reason?.trim().slice(0, 300) || undefined;
    const days = args.validityDays === undefined ? undefined : Math.round(args.validityDays);
    if (days !== undefined && !(days >= 1 && days <= 3650)) throw new ConvexError("Durée de validité invalide.");
    let code = "";
    for (let attempt = 0; attempt < 10 && !code; attempt++) {
      const candidate = `BATIRE-${Array.from({ length: 6 }, () => PROMO_ALPHABET[Math.floor(Math.random() * PROMO_ALPHABET.length)]).join("")}`;
      if (!(await ctx.db.query("btPromoCodes").withIndex("by_code", q => q.eq("code", candidate)).unique())) code = candidate;
    }
    if (!code) throw new ConvexError("Génération du code impossible, réessayez.");
    const now = Date.now();
    const expiresAt = days ? now + days * 86_400_000 : undefined;
    const promoId = await ctx.db.insert("btPromoCodes", { code, kind: args.kind, value, reason, sourceOrderId: order?._id, customerEmail, expiresAt, createdBy: actor.name ?? actor.email ?? actor.subject, createdAt: now, ...(args.sendEmail ? { emailedAt: now } : {}) });
    if (args.sendEmail && customerEmail) await ctx.scheduler.runAfter(0, internal.batireEmails.sendPromoCode, { to: customerEmail, firstName: order?.customer.firstName ?? "", code, kind: args.kind, value, reason, expiresAt });
    return { promoId, code };
  },
});

/** Tous les codes promo (page Codes promo du CRM), avec la demande d'origine. */
export const listPromoCodes = query({
  args: {},
  handler: async (ctx) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    const codes = await ctx.db.query("btPromoCodes").order("desc").take(1000);
    return await Promise.all(codes.map(async promo => {
      const source = promo.sourceOrderId ? await ctx.db.get(promo.sourceOrderId) : null;
      const usedOrders = await Promise.all((promo.usedOrderIds ?? []).map(id => ctx.db.get(id)));
      const releasable = Boolean(promo.usedAt) && usedOrders.every(order => !order || order.status === "en_attente" || order.status === "annulee");
      return {
        ...promo, releasable,
        source: source ? { reference: source.pickupReference ?? source.purchaseReference ?? source.reference, customerName: [source.customer.firstName, source.customer.lastName].filter(Boolean).join(" "), materialTitle: source.materialTitle } : null,
      };
    }));
  },
});

export const promoCodeAction = mutation({
  args: { promoId: v.id("btPromoCodes"), action: v.union(v.literal("email"), v.literal("cancel"), v.literal("release")) },
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const promo = await ctx.db.get(args.promoId);
    if (!promo) throw new ConvexError("Code promo introuvable.");
    if (args.action === "cancel") {
      if (promo.usedAt) throw new ConvexError("Ce code a déjà été utilisé.");
      await ctx.db.patch(promo._id, { canceledAt: Date.now() });
    } else if (args.action === "release") {
      const orders = await Promise.all((promo.usedOrderIds ?? []).map(id => ctx.db.get(id)));
      if (!promo.usedAt || orders.some(order => order && order.status !== "en_attente" && order.status !== "annulee")) throw new ConvexError("Ce code a servi à une commande réglée ou réservée.");
      await ctx.db.patch(promo._id, { usedAt: undefined, usedOrderIds: undefined, usedReference: undefined, usedDiscountCents: undefined });
    } else {
      const problem = promoProblem(promo);
      if (problem) throw new ConvexError(problem);
      const order = promo.sourceOrderId ? await ctx.db.get(promo.sourceOrderId) : null;
      const to = order?.customer.email ?? promo.customerEmail;
      if (!to) throw new ConvexError("Aucun email client.");
      await ctx.db.patch(promo._id, { emailedAt: Date.now() });
      await ctx.scheduler.runAfter(0, internal.batireEmails.sendPromoCode, { to, firstName: order?.customer.firstName ?? "", code: promo.code, kind: promo.kind, value: promo.value, reason: promo.reason, expiresAt: promo.expiresAt });
    }
  },
});

/* ------------------------------------------------------------------ */
/* Emplacements de stockage                                             */
/* ------------------------------------------------------------------ */

const STORAGE_LOCATIONS = ["comptoir_c", "recyclerie_pays_de_bray", "esspace_150", "usine_agile", "dechet_lab"] as const;
const slotKind = v.optional(v.union(v.literal("stockage"), v.literal("depart"), v.literal("arrivee")));

function cleanSlot(location: string, label: string) {
  if (!(STORAGE_LOCATIONS as readonly string[]).includes(location)) throw new ConvexError("Lieu inconnu.");
  const clean = label.trim().replace(/\s+/g, " ");
  if (!clean || clean.length > 80) throw new ConvexError("Indiquez l’emplacement (80 caractères max).");
  return clean;
}

async function assertUniqueSlot(ctx: MutationCtx, location: string, label: string, except?: Id<"btStorageSlots">) {
  const existing = await ctx.db.query("btStorageSlots").withIndex("by_location", q => q.eq("location", location)).collect();
  if (existing.some(slot => slot._id !== except && slot.label.toLocaleLowerCase("fr-FR") === label.toLocaleLowerCase("fr-FR"))) throw new ConvexError("Cet emplacement existe déjà pour ce lieu.");
}

export const listStorageSlots = query({
  args: {},
  handler: async (ctx) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "read");
    const slots = await ctx.db.query("btStorageSlots").collect();
    return slots.sort((a, b) => a.location.localeCompare(b.location) || a.label.localeCompare(b.label, "fr", { numeric: true }));
  },
});

export const createStorageSlot = mutation({
  args: { location: v.string(), label: v.string(), kind: slotKind },
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "update");
    const label = cleanSlot(args.location, args.label);
    await assertUniqueSlot(ctx, args.location, label);
    const now = Date.now();
    return await ctx.db.insert("btStorageSlots", { location: args.location, label, kind: args.kind ?? "stockage", createdAt: now, updatedAt: now });
  },
});

/** Renommer un emplacement met aussi à jour les matériaux qui y sont rangés. */
export const updateStorageSlot = mutation({
  args: { slotId: v.id("btStorageSlots"), location: v.string(), label: v.string(), kind: slotKind },
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "update");
    const slot = await ctx.db.get(args.slotId);
    if (!slot) throw new ConvexError("Emplacement introuvable.");
    const label = cleanSlot(args.location, args.label);
    await assertUniqueSlot(ctx, args.location, label, slot._id);
    const now = Date.now();
    await ctx.db.patch(slot._id, { location: args.location, label, ...(args.kind ? { kind: args.kind } : {}), updatedAt: now });
    if (label === slot.label && args.location === slot.location) return 0;
    let moved = 0;
    for await (const material of ctx.db.query("btMaterials")) {
      if (material.location !== slot.label || storageSiteId(material.depot) !== slot.location) continue;
      await ctx.db.patch(material._id, { location: label, ...(args.location !== slot.location ? { depot: storageSiteName(args.location) } : {}), updatedAt: now });
      moved++;
    }
    return moved;
  },
});

/** Les matériaux gardent leur emplacement en texte : la suppression ne vide aucune fiche. */
export const removeStorageSlot = mutation({
  args: { slotId: v.id("btStorageSlots") },
  handler: async (ctx, { slotId }) => {
    await requireCrmPermission(ctx, PAGE_MATERIAUX, "update");
    await ctx.db.delete(slotId);
  },
});


/* ------------------------------------------------------------------ */
/* Facturation : devis et factures (Recyclerie / MATERIOSOL)           */
/* ------------------------------------------------------------------ */

type Issuer = "recyclerie" | "materiosol";
const issuerOfCategory = (category: string): Issuer => isRecyclerieFurniture(category) ? "recyclerie" : "materiosol";
const ISSUER_PREFIX: Record<Issuer, string> = { recyclerie: "RPB", materiosol: "MS" };
const fold = (value: string) => value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLocaleLowerCase("fr-FR");
const clean = (value?: string, max = 200) => { const text = value?.trim().replace(/\s+/g, " "); return text ? text.slice(0, max) : undefined; };
const isoDay = (at: number) => new Date(at).toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const addDays = (day: string, days: number) => { const date = new Date(`${day}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + days); return date.toISOString().slice(0, 10); };

const billingClientFields = {
  company: v.optional(v.string()), firstName: v.optional(v.string()), lastName: v.optional(v.string()),
  email: v.optional(v.string()), phone: v.optional(v.string()), address: v.optional(v.string()),
  postalCode: v.optional(v.string()), city: v.optional(v.string()), siret: v.optional(v.string()), vatNumber: v.optional(v.string()),
};

function cleanClient(client: Record<string, string | undefined>) {
  const result = {
    company: clean(client.company), firstName: clean(client.firstName, 100), lastName: clean(client.lastName, 100),
    email: clean(client.email, 200)?.toLowerCase(), phone: clean(client.phone, 40), address: clean(client.address, 300),
    postalCode: clean(client.postalCode, 20), city: clean(client.city, 120), siret: clean(client.siret, 30), vatNumber: clean(client.vatNumber, 30),
  };
  if (!result.company && !result.firstName && !result.lastName) throw new ConvexError("Indiquez le nom du client ou sa raison sociale.");
  if (result.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result.email)) throw new ConvexError("Adresse email du client invalide.");
  return result;
}

/** Articles Bâtire à ajouter à un devis, avec leur émetteur de facture. */
export const searchBillingMaterials = query({
  args: { search: v.string() },
  handler: async (ctx, { search }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    const needle = fold(search.trim());
    if (needle.length < 2) return [];
    const rows = await ctx.db.query("btMaterials").order("desc").take(3000);
    const found = rows.filter(material => [material.title, material.reference, material.qrReference, material.brand].some(value => value && fold(value).includes(needle))).slice(0, 20);
    return await Promise.all(found.map(async material => ({
      _id: material._id, title: material.title, price: material.price, unit: material.unit, quantity: material.quantity, status: material.status,
      category: material.category, reference: material.reference ?? material.qrReference, depot: material.depot,
      issuer: issuerOfCategory(material.category), thumbUrl: material.photos[0] ? await thumbnailUrl(ctx, material.photos[0]) : null,
    })));
  },
});

/** Clients : ceux de la facturation et les comptes de la boutique (profils donateurs / clients). */
export const searchBillingClients = query({
  args: { search: v.string() },
  handler: async (ctx, { search }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    const needle = fold(search.trim());
    if (needle.length < 2) return [];
    const match = (values: Array<string | undefined>) => values.some(value => value && fold(value).includes(needle));
    const billing = (await ctx.db.query("btBillingClients").take(2000)).filter(client => match([client.company, client.firstName, client.lastName, client.email, client.phone, client.city, `${client.firstName ?? ""} ${client.lastName ?? ""}`]));
    const known = new Set(billing.map(client => client.email).filter(Boolean));
    const profiles = (await ctx.db.query("btDonorProfiles").take(3000)).filter(profile => !(profile.email && known.has(profile.email.toLowerCase())) && match([profile.company, profile.firstName, profile.lastName, profile.email, profile.phone, profile.city, `${profile.firstName ?? ""} ${profile.lastName ?? ""}`]));
    const pick = (row: { company?: string; firstName?: string; lastName?: string; email?: string; phone?: string; address?: string; postalCode?: string; city?: string; siret?: string }) =>
      ({ company: row.company, firstName: row.firstName, lastName: row.lastName, email: row.email, phone: row.phone, address: row.address, postalCode: row.postalCode, city: row.city, siret: row.siret });
    return [
      ...billing.slice(0, 15).map(client => ({ source: "facturation" as const, clientId: client._id, ...pick(client), vatNumber: client.vatNumber })),
      ...profiles.slice(0, 10).map(profile => ({ source: "boutique" as const, clientId: undefined, ...pick(profile), vatNumber: undefined })),
    ];
  },
});

export const createBillingClient = mutation({
  args: billingClientFields,
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const client = cleanClient(args);
    const now = Date.now();
    return await ctx.db.insert("btBillingClients", { ...client, createdAt: now, updatedAt: now });
  },
});

export const listBillingDocs = query({
  args: { type: v.union(v.literal("devis"), v.literal("facture")) },
  handler: async (ctx, { type }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    const docs = await ctx.db.query("btBillingDocs").withIndex("by_type", q => q.eq("type", type)).order("desc").take(500);
    return await Promise.all(docs.map(async doc => {
      const linked = doc.invoiceId ? await ctx.db.get(doc.invoiceId) : doc.sourceQuoteId ? await ctx.db.get(doc.sourceQuoteId) : null;
      const order = doc.orderId ? await ctx.db.get(doc.orderId) : null;
      return { ...doc, client: await completeClient(ctx, doc.client, { clientId: doc.clientId, userId: order?.userId }), linkedNumber: linked?.number };
    }));
  },
});

export const billingDocById = internalQuery({
  args: { id: v.id("btBillingDocs") },
  handler: async (ctx, { id }) => await ctx.db.get(id),
});

export const markBillingDocSent = internalMutation({
  args: { id: v.id("btBillingDocs"), to: v.string() },
  handler: async (ctx, { id, to }) => { await ctx.db.patch(id, { sentAt: Date.now(), sentTo: to }); },
});

/** Envoie le PDF (généré dans le navigateur, celui que l'équipe vient de prévisualiser) au client. */
export const sendBillingDoc = action({
  args: { id: v.id("btBillingDocs"), to: v.string(), message: v.optional(v.string()), pdfBase64: v.string() },
  handler: async (ctx, args) => {
    const access = await ctx.runQuery(api.permissions.myAccess, {});
    if (!accessAllows(access, PAGE_DEMANDES, "update")) throw new ConvexError("Accès CRM insuffisant.");
    const doc = await ctx.runQuery(internal.batire.billingDocById, { id: args.id });
    if (!doc) throw new ConvexError("Document introuvable.");
    const to = args.to.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new ConvexError("Adresse email invalide.");
    if (!/^[A-Za-z0-9+/]+=*$/.test(args.pdfBase64) || args.pdfBase64.length > 4_000_000) throw new ConvexError("PDF invalide.");
    const issuerName = doc.issuer === "recyclerie" ? "Recyclerie du Pays de Bray" : "MATERIOSOL";
    const fr = (day?: string) => day ? new Date(`${day}T12:00:00Z`).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris" }) : undefined;
    const name = doc.client.company ? "" : [doc.client.firstName, doc.client.lastName].filter(Boolean).join(" ");
    const ok = await sendBillingDocMail({
      to, name, type: doc.type, number: doc.number, issuerName,
      total: (doc.totalCents / 100).toLocaleString("fr-FR", { style: "currency", currency: "EUR" }),
      until: fr(doc.type === "devis" ? doc.validUntil : doc.dueDate), message: args.message?.trim().slice(0, 2000) || undefined, pdfBase64: args.pdfBase64,
    });
    if (!ok) throw new ConvexError("L’email n’a pas pu être envoyé. Réessayez dans un instant.");
    await ctx.runMutation(internal.batire.markBillingDocSent, { id: args.id, to });
  },
});

type BillingClientData = Doc<"btBillingDocs">["client"];
const CLIENT_KEYS = ["company", "firstName", "lastName", "email", "phone", "address", "postalCode", "city", "siret", "vatNumber"] as const;

/**
 * Coordonnées complètes d'un client : ce qui est saisi d'abord, puis sa fiche
 * de facturation, puis son compte boutique (adresse, SIRET…). Une demande ne
 * porte que nom, email et téléphone.
 */
export async function completeClient(ctx: QueryCtx | MutationCtx, client: BillingClientData, refs: { clientId?: Id<"btBillingClients">; userId?: string } = {}): Promise<BillingClientData> {
  const billing = (refs.clientId ? await ctx.db.get(refs.clientId) : null)
    ?? (client.email ? await ctx.db.query("btBillingClients").withIndex("by_email", q => q.eq("email", client.email!.toLowerCase())).first() : null);
  const profile = refs.userId ? await ctx.db.query("btDonorProfiles").withIndex("by_clerkId", q => q.eq("clerkId", refs.userId!)).unique() : null;
  const result: BillingClientData = { ...client };
  // Adresse de facturation de l'espace client : prioritaire sur toute adresse plus ancienne.
  if (profile?.address?.trim() && profile.postalCode?.trim() && profile.city?.trim()) {
    result.address = profile.address.trim();
    result.postalCode = profile.postalCode.trim();
    result.city = profile.city.trim();
  }
  for (const key of CLIENT_KEYS) {
    if (result[key]?.trim()) continue;
    const value = (billing as Record<string, unknown> | null)?.[key] ?? (profile as Record<string, unknown> | null)?.[key];
    if (typeof value === "string" && value.trim()) result[key] = value.trim();
  }
  return result;
}

/** Client d'une demande, complété (adresse…) pour pré-remplir un devis / une facture. */
export const orderBillingClient = query({
  args: { orderId: v.id("btOrders") },
  handler: async (ctx, { orderId }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    const order = await ctx.db.get(orderId);
    if (!order) return null;
    const { company, firstName, lastName, email, phone } = order.customer;
    return await completeClient(ctx, { company, firstName, lastName, email, phone }, { userId: order.userId });
  },
});

/** Devis et factures d'une demande (onglet Facturation de la popup). */
export const orderBillingDocs = query({
  args: { orderId: v.id("btOrders") },
  handler: async (ctx, { orderId }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "read");
    const own = await ctx.db.query("btBillingDocs").withIndex("by_orderId", q => q.eq("orderId", orderId)).order("desc").collect();
    const order = await ctx.db.get(orderId);
    // Facture de panier émise depuis une autre demande de la même commande.
    const shared = order?.purchaseReference
      ? (await ctx.db.query("btBillingDocs").withIndex("by_purchaseReference", q => q.eq("purchaseReference", order.purchaseReference)).collect()).filter(doc => doc.orderIds?.includes(orderId) && !own.some(mine => mine._id === doc._id))
      : [];
    const docs = [...own, ...shared];
    return await Promise.all(docs.map(async doc => {
      const linked = doc.invoiceId ? await ctx.db.get(doc.invoiceId) : doc.sourceQuoteId ? await ctx.db.get(doc.sourceQuoteId) : null;
      return { ...doc, client: await completeClient(ctx, doc.client, { clientId: doc.clientId, userId: order?.userId }), linkedNumber: linked?.number };
    }));
  },
});

async function nextBillingNumber(ctx: MutationCtx, issuer: Issuer, type: "devis" | "facture", issueDate: string) {
  const year = Number(issueDate.slice(0, 4));
  const last = await ctx.db.query("btBillingDocs").withIndex("by_issuer_type_year_seq", q => q.eq("issuer", issuer).eq("type", type).eq("year", year)).order("desc").first();
  const seq = (last?.seq ?? 0) + 1;
  return { year, seq, number: `${type === "devis" ? "DEV" : "FAC"}-${ISSUER_PREFIX[issuer]}-${year}-${String(seq).padStart(4, "0")}` };
}

/**
 * Émet un devis ou une facture. L'émetteur découle des articles : mobilier →
 * Recyclerie, le reste → MATERIOSOL. Un document ne mélange pas les deux.
 */
export const createBillingDoc = mutation({
  args: {
    type: v.union(v.literal("devis"), v.literal("facture")),
    issuer: v.optional(v.union(v.literal("recyclerie"), v.literal("materiosol"))),
    clientId: v.optional(v.id("btBillingClients")),
    client: v.object(billingClientFields),
    lines: v.array(v.object({ materialId: v.optional(v.id("btMaterials")), label: v.string(), quantity: v.number(), unit: v.optional(v.string()), unitPriceCents: v.number() })),
    vatRate: v.number(),
    validityDays: v.optional(v.number()),
    dueDays: v.optional(v.number()),
    notes: v.optional(v.string()),
    orderId: v.optional(v.id("btOrders")),
  },
  handler: async (ctx, args) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const actor = await requireUser(ctx);
    const sourceOrder = args.orderId ? await ctx.db.get(args.orderId) : null;
    if (args.orderId && !sourceOrder) throw new ConvexError("Demande introuvable.");
    const client = await completeClient(ctx, cleanClient(args.client), { clientId: args.clientId, userId: sourceOrder?.userId });
    if (!args.lines.length || args.lines.length > 60) throw new ConvexError("Le document doit compter entre 1 et 60 lignes.");
    if (![0, 5.5, 10, 20].includes(args.vatRate)) throw new ConvexError("Taux de TVA invalide.");
    const issuers = new Set<Issuer>();
    const lines = [];
    for (const line of args.lines) {
      const label = clean(line.label, 300);
      if (!label) throw new ConvexError("Chaque ligne doit avoir une désignation.");
      if (!Number.isFinite(line.quantity) || line.quantity <= 0 || line.quantity > 1_000_000) throw new ConvexError(`Quantité invalide pour « ${label} ».`);
      // Une ligne libre peut être négative (remise, code promo) ; un article, non.
      if (!Number.isInteger(line.unitPriceCents) || line.unitPriceCents < (line.materialId ? 0 : -100_000_000) || line.unitPriceCents > 100_000_000) throw new ConvexError(`Prix invalide pour « ${label} ».`);
      if (line.materialId) {
        const material = await ctx.db.get(line.materialId);
        if (!material) throw new ConvexError(`Article introuvable : « ${label} ».`);
        issuers.add(issuerOfCategory(material.category));
      }
      lines.push({ materialId: line.materialId, label, quantity: line.quantity, unit: clean(line.unit, 20), unitPriceCents: line.unitPriceCents });
    }
    if (issuers.size > 1) throw new ConvexError("Le mobilier est facturé par la Recyclerie et les autres matériaux par MATERIOSOL : faites deux documents.");
    const issuer = [...issuers][0] ?? args.issuer;
    if (!issuer) throw new ConvexError("Choisissez l’émetteur du document.");
    const totalCents = lines.reduce((sum, line) => sum + Math.round(line.quantity * line.unitPriceCents), 0);
    if (totalCents < 0) throw new ConvexError("Le total du document ne peut pas être négatif.");
    const now = Date.now();
    const issueDate = isoDay(now);
    const { year, seq, number } = await nextBillingNumber(ctx, issuer, args.type, issueDate);
    let clientId = args.clientId;
    if (!clientId && client.email) clientId = (await ctx.db.query("btBillingClients").withIndex("by_email", q => q.eq("email", client.email)).first())?._id;
    if (!clientId) clientId = await ctx.db.insert("btBillingClients", { ...client, createdAt: now, updatedAt: now });
    const days = (value: number | undefined, fallback: number) => Math.min(365, Math.max(0, Math.round(value ?? fallback)));
    const id = await ctx.db.insert("btBillingDocs", {
      type: args.type, issuer, number, year, seq, status: args.type === "devis" ? "en_attente" : "a_regler",
      clientId, client, lines, vatRate: args.vatRate, totalCents, issueDate,
      ...(args.type === "devis" ? { validUntil: addDays(issueDate, days(args.validityDays, 30)) } : { dueDate: addDays(issueDate, days(args.dueDays, 30)) }),
      notes: clean(args.notes, 1000), orderId: args.orderId, createdBy: actor.name ?? actor.email ?? actor.subject, createdAt: now, statusAt: now,
    });
    return { id, number };
  },
});

export const setQuoteStatus = mutation({
  args: { id: v.id("btBillingDocs"), status: v.union(v.literal("en_attente"), v.literal("accepte"), v.literal("refuse"), v.literal("annule")) },
  handler: async (ctx, { id, status }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const doc = await ctx.db.get(id);
    if (!doc || doc.type !== "devis") throw new ConvexError("Devis introuvable.");
    if (doc.invoiceId) throw new ConvexError("Ce devis a déjà été facturé.");
    await ctx.db.patch(id, { status, statusAt: Date.now() });
  },
});

/** Devis accepté → facture (mêmes lignes, client et émetteur), numérotée à part. */
export const convertQuoteToInvoice = mutation({
  args: { id: v.id("btBillingDocs"), dueDays: v.optional(v.number()) },
  handler: async (ctx, { id, dueDays }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const actor = await requireUser(ctx);
    const quote = await ctx.db.get(id);
    if (!quote || quote.type !== "devis") throw new ConvexError("Devis introuvable.");
    if (quote.invoiceId) throw new ConvexError("Ce devis a déjà été facturé.");
    if (quote.status === "refuse" || quote.status === "annule") throw new ConvexError("Un devis refusé ou annulé ne peut pas être facturé.");
    const now = Date.now();
    const issueDate = isoDay(now);
    const { year, seq, number } = await nextBillingNumber(ctx, quote.issuer, "facture", issueDate);
    const invoiceId = await ctx.db.insert("btBillingDocs", {
      type: "facture", issuer: quote.issuer, number, year, seq, status: "a_regler", clientId: quote.clientId, client: quote.client, lines: quote.lines,
      vatRate: quote.vatRate, totalCents: quote.totalCents, issueDate, dueDate: addDays(issueDate, Math.min(365, Math.max(0, Math.round(dueDays ?? 30)))),
      notes: quote.notes, sourceQuoteId: quote._id, orderId: quote.orderId, createdBy: actor.name ?? actor.email ?? actor.subject, createdAt: now, statusAt: now,
    });
    await ctx.db.patch(quote._id, { status: "accepte", invoiceId, statusAt: now });
    return { id: invoiceId, number };
  },
});

export const setInvoicePaid = mutation({
  args: { id: v.id("btBillingDocs"), paid: v.boolean(), paymentMethod: v.optional(v.string()) },
  handler: async (ctx, { id, paid, paymentMethod }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const doc = await ctx.db.get(id);
    if (!doc || doc.type !== "facture") throw new ConvexError("Facture introuvable.");
    const now = Date.now();
    await ctx.db.patch(id, paid ? { status: "payee", paidAt: now, paymentMethod: clean(paymentMethod, 60), statusAt: now } : { status: "a_regler", paidAt: undefined, paymentMethod: undefined, statusAt: now });
  },
});


export const PAYMENT_LABELS: Record<string, string> = { card: "Carte bancaire", cash: "Espèces", bank_transfer: "Virement" };

/**
 * Facture d'une demande payée : lot, transfert, remise du code promo, au
 * montant réellement encaissé (TTC, TVA 20 %). Ne fait rien si la demande a
 * déjà la sienne.
 */
/** Facture d'une demande : la sienne, ou celle du panier qui la couvre. */
export async function invoiceOfOrder(ctx: QueryCtx, order: Doc<"btOrders">) {
  const own = (await ctx.db.query("btBillingDocs").withIndex("by_orderId", q => q.eq("orderId", order._id)).collect()).find(doc => doc.type === "facture");
  if (own || !order.purchaseReference) return own ?? null;
  return (await ctx.db.query("btBillingDocs").withIndex("by_purchaseReference", q => q.eq("purchaseReference", order.purchaseReference)).collect())
    .find(doc => doc.type === "facture" && doc.orderIds?.includes(order._id)) ?? null;
}

/** Lignes de facture d'une demande : lot, transfert, remise du code promo. */
function orderInvoiceLines(order: Doc<"btOrders">) {
  const fee = order.pickupFeeCents ?? 0;
  const discount = order.discountCents ?? 0;
  const goods = order.amountCents - fee + discount;
  const unitCents = Math.round(order.unitPrice * 100);
  // Quantité fractionnaire dont l'arrondi diffère de l'encaissé : une seule ligne au montant exact.
  const lot = Math.round(order.quantity * unitCents) === goods
    ? { materialId: order.materialId, label: order.materialTitle, quantity: order.quantity, unit: order.unit, unitPriceCents: unitCents }
    : { materialId: order.materialId, label: `${order.materialTitle} — ${order.quantity} ${order.unit}`, quantity: 1, unit: undefined, unitPriceCents: goods };
  return [lot,
    ...(fee ? [{ materialId: undefined, label: "Transfert vers le lieu de retrait", quantity: 1, unit: undefined, unitPriceCents: fee }] : []),
    ...(discount ? [{ materialId: undefined, label: `Remise${order.promoCode ? ` · code ${order.promoCode}` : ""}`, quantity: 1, unit: undefined, unitPriceCents: -discount }] : []),
  ];
}

/** Une demande encore à régler (ni payée, ni annulée, ni perdue) retient la facture du panier. */
const awaitingPayment = (order: Doc<"btOrders">) => (order.status === "en_attente" || order.status === "reservee") && !order.lostAt;

async function ensureOrderInvoice(ctx: MutationCtx, orderId: Id<"btOrders">, createdBy = "Automatique (paiement)", force = false) {
  const order = await ctx.db.get(orderId);
  if (!order || order.status !== "payee") return null;
  const existing = await invoiceOfOrder(ctx, order);
  if (existing) return existing._id;
  const material = await ctx.db.get(order.materialId);
  const issuer = issuerOfCategory(material?.category ?? "");
  // Panier : UNE facture pour toutes ses demandes chez cet émetteur, émise quand la dernière est réglée.
  let group: Doc<"btOrders">[] = [order];
  if (order.purchaseReference) {
    const siblings = [];
    for (const row of await ctx.db.query("btOrders").withIndex("by_purchaseReference", q => q.eq("purchaseReference", order.purchaseReference)).collect()) {
      const rowMaterial = row._id === order._id ? material : await ctx.db.get(row.materialId);
      if (issuerOfCategory(rowMaterial?.category ?? "") === issuer) siblings.push(row);
    }
    if (!force && siblings.some(awaitingPayment)) return null;
    group = [];
    for (const row of siblings) if (row.status === "payee" && !(await invoiceOfOrder(ctx, row))) group.push(row);
    group.sort((a, b) => a._creationTime - b._creationTime);
  }
  const lines = group.flatMap(orderInvoiceLines);
  const now = Date.now();
  const issueDate = isoDay(now);
  const { year, seq, number } = await nextBillingNumber(ctx, issuer, "facture", issueDate);
  const customer = order.customer;
  const client = await completeClient(ctx, { company: customer.company, firstName: customer.firstName, lastName: customer.lastName, email: customer.email, phone: customer.phone }, { userId: order.userId });
  const clientId = (await ctx.db.query("btBillingClients").withIndex("by_email", q => q.eq("email", customer.email)).first())?._id
    ?? await ctx.db.insert("btBillingClients", { ...client, createdAt: now, updatedAt: now });
  return await ctx.db.insert("btBillingDocs", {
    type: "facture", issuer, number, year, seq, status: "payee", clientId, client, lines, vatRate: 20,
    totalCents: lines.reduce((sum, line) => sum + Math.round(line.quantity * line.unitPriceCents), 0),
    issueDate, dueDate: issueDate,
    notes: group.length > 1 ? `Commande Bâtire #${order.purchaseReference} · ${group.length} articles` : `Demande Bâtire #${order.pickupReference ?? order.purchaseReference ?? order.reference}`,
    orderId, purchaseReference: order.purchaseReference, orderIds: group.map(row => row._id),
    paidAt: Math.max(...group.map(row => row.paidAt ?? now)), paymentMethod: PAYMENT_LABELS[order.paymentMethod ?? "card"],
    createdBy, createdAt: now, statusAt: now,
  });
}

/** Pour une demande payée sans facture (ancienne, ou génération échouée) : émet sa facture. */
export const generateOrderInvoice = mutation({
  args: { orderId: v.id("btOrders") },
  handler: async (ctx, { orderId }) => {
    await requireCrmPermission(ctx, PAGE_DEMANDES, "update");
    const actor = await requireUser(ctx);
    const order = await ctx.db.get(orderId);
    if (!order || order.status !== "payee") throw new ConvexError("La demande n’est pas payée.");
    const id = await ensureOrderInvoice(ctx, orderId, actor.name ?? actor.email ?? actor.subject, true);
    if (!id) throw new ConvexError("Facture impossible à générer.");
    return id;
  },
});
