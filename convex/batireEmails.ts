/**
 * Emails Bâtire.
 *
 * Gabarit et expéditeur propres à Bâtire : un donateur qui reçoit la réponse à
 * son don ne doit pas lire une lettre de la Recyclerie.
 */
import { internalAction } from "./_generated/server";
import { v } from "convex/values";
import { esc, resendSend, storageImageUrl } from "./emails";

const FROM = "Bâtire <no-reply@mesoutils.eco-solidaire.fr>";

/** Bleu et vert du logo BâtiRe (`brand-600` / `brand-700` de l'app). */
const BRAND = "#2795b3";
const BRAND_DARK = "#1e718a";
const BRAND_GREEN = "#8fbe2a";

function appUrl() {
  return (process.env.BATIRE_APP_URL ?? "https://batire.groupemes.fr").replace(/\/$/, "");
}

function button(href: string, label: string) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:separate;margin:4px 0 22px;">
    <tr><td style="border-radius:12px;background:${BRAND_DARK};">
      <a href="${href}" target="_blank" style="display:inline-block;padding:13px 24px;font-family:Helvetica,Arial,sans-serif;font-size:14px;font-weight:700;line-height:1;color:#ffffff;text-decoration:none;border-radius:12px;">${esc(label)}</a>
    </td></tr>
  </table>`;
}

/**
 * Visuel d'un produit, servi par l'action HTTP de Convex : une URL signée
 * expire, et un client qui rouvre son email six mois plus tard n'aurait plus
 * qu'un cadre vide.
 */
function productImage(storageId: string | undefined) {
  if (!storageId) return "";
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 22px;border-collapse:collapse;">
    <tr><td align="center" style="background:#f3f9fb;border:1px solid #d7eaf0;border-radius:14px;padding:12px;">
      <img src="${storageImageUrl(storageId)}" alt="" width="480" style="display:block;width:100%;max-width:480px;height:auto;border:0;border-radius:8px;outline:none;text-decoration:none;" />
    </td></tr>
  </table>`;
}

/** Encart de citation : motif de refus, consignes de dépôt. */
function note(title: string, body: string) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 22px;background:#f3f9fb;border:1px solid #d7eaf0;border-left:4px solid ${BRAND};border-radius:12px;">
    <tr><td style="padding:14px 18px;font-family:Helvetica,Arial,sans-serif;">
      <p style="margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:#1e718a;">${esc(title)}</p>
      <p style="margin:0;font-size:14px;line-height:1.6;color:#3f3f46;white-space:pre-line;">${esc(body)}</p>
    </td></tr>
  </table>`;
}

function shell(opts: { preheader: string; heading: string; intro: string; contentHtml?: string }) {
  return `<!DOCTYPE html>
<html lang="fr">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light" />
    <style>@media (max-width:600px){.container{width:100% !important;}.px{padding-left:20px !important;padding-right:20px !important;}}</style>
  </head>
  <body style="margin:0;padding:0;background:#eef6f8;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(opts.preheader)}</div>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#eef6f8;padding:24px 12px;">
      <tr><td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" width="600" class="container" style="width:600px;max-width:600px;background:#ffffff;border-radius:20px;overflow:hidden;border:1px solid #dbe9ee;box-shadow:0 10px 40px rgba(24,24,27,0.06);">
          <tr>
            <td class="px" style="padding:22px 32px;border-bottom:1px solid #e3eff3;border-top:4px solid ${BRAND};border-image:linear-gradient(90deg, ${BRAND} 0%, ${BRAND} 55%, ${BRAND_GREEN} 55%, ${BRAND_GREEN} 100%) 1;">
              <table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr>
                <td style="padding:0 16px 0 0;vertical-align:middle;"><img src="${appUrl()}/logo-BATIRE.jpg" alt="bâtiRE" width="64" height="64" style="display:block;width:64px;height:64px;border:0;outline:none;text-decoration:none;" /></td>
                <td style="vertical-align:middle;border-left:1px solid #e3eff3;padding-left:16px;">
                  <p style="margin:0;font-family:Helvetica,Arial,sans-serif;font-size:13px;font-weight:700;color:${BRAND_DARK};">Matériaux de réemploi</p>                </td>
              </tr></table>
            </td>
          </tr>
          <tr>
            <td class="px" style="padding:30px 32px;">
              <h1 style="margin:0 0 14px;font-family:Helvetica,Arial,sans-serif;font-size:22px;line-height:1.25;color:#18181b;">${esc(opts.heading)}</h1>
              <p style="margin:0 0 20px;font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.65;color:#3f3f46;">${opts.intro}</p>
              ${opts.contentHtml ?? ""}
            </td>
          </tr>
          <tr>
            <td class="px" style="padding:20px 32px;background:#f3f9fb;border-top:1px solid #e3eff3;">
              <p style="margin:0;font-family:Helvetica,Arial,sans-serif;font-size:11px;line-height:1.6;color:#94a3b8;">
                Message automatique — merci de ne pas y répondre. Une question ? Appelez BâtiRe au <a href="tel:+33375150475" style="color:${BRAND};font-weight:700;text-decoration:none;">03 75 15 04 75</a> ou écrivez-nous depuis la messagerie de votre espace client.
              </p>
            </td>
          </tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
}

/** Réponse de l'équipe à un don proposé depuis la boutique. */
export const sendDonationDecision = internalAction({
  args: {
    to: v.string(),
    firstName: v.string(),
    reference: v.string(),
    title: v.string(),
    accepted: v.boolean(),
    /** Le donateur a demandé un enlèvement : on ne lui parle pas de dépôt. */
    pickup: v.optional(v.boolean()),
    /** Consignes de dépôt si accepté, motif si refusé. */
    message: v.optional(v.string()),
  },
  handler: async (_ctx, args) => {
    const lot = `<strong>${esc(args.title)}</strong> (${esc(args.reference)})`;
    const html = args.accepted
      ? shell({
          preheader: `Votre don ${args.reference} est accepté.`,
          heading: "Don accepté",
          intro:
            `Bonjour ${esc(args.firstName)},<br/><br/>` +
            (args.pickup
              ? `Votre don ${lot} est accepté. Nous vous recontactons pour convenir de l'enlèvement à l'adresse indiquée.`
              : `Votre don ${lot} est accepté. Vous pouvez le déposer au dépôt pendant les horaires d'ouverture.`),
          contentHtml:
            (args.message
              ? note(args.pickup ? "Conditions d'enlèvement" : "Conditions de dépôt", args.message)
              : "") +
            button(`${appUrl()}/mon-compte`, "Suivre mon don") +
            `<p style="margin:0;font-family:Helvetica,Arial,sans-serif;font-size:13px;line-height:1.6;color:#71717a;">Gardez la référence ${esc(args.reference)} sous la main : elle nous sert à retrouver votre don.</p>`,
        })
      : shell({
          preheader: `Votre don ${args.reference} n'a pas été retenu.`,
          heading: "Don non retenu",
          intro:
            `Bonjour ${esc(args.firstName)},<br/><br/>` +
            `Malheureusement, votre don ${lot} n'a pas été accepté.`,
          contentHtml:
            (args.message ? note("Motif", args.message) : "") +
            button(`${appUrl()}/don/nouveau`, "Proposer un autre don"),
        });

    await resendSend(
      args.to,
      args.accepted
        ? `Don accepté — ${args.title}`
        : `Don non retenu — ${args.title}`,
      html,
      FROM,
    );
  },
});

/** Un lot recherché vient d'arriver en boutique. */
export const sendSearchAlert = internalAction({
  args: {
    materialId: v.string(),
    title: v.string(),
    category: v.string(),
    family: v.optional(v.string()),
    subcategory: v.optional(v.string()),
    price: v.number(),
    unit: v.string(),
    /** Ouverture à la vente, si le lot n'est pas encore disponible. */
    availableFrom: v.optional(v.number()),
    /** Première photo du lot : un matériau se reconnaît à l'œil. */
    imageStorageId: v.optional(v.string()),
    recipients: v.array(
      v.object({
        email: v.string(),
        name: v.optional(v.string()),
        /** La branche demandée, rappelée au client : il a pu en poser plusieurs. */
        wanted: v.string(),
      }),
    ),
  },
  handler: async (_ctx, args) => {
    const path = [args.category, args.family, args.subcategory].filter(Boolean).join(" › ");
    const price = `${args.price.toLocaleString("fr-FR", {
      style: "currency",
      currency: "EUR",
    })} / ${args.unit}`;
    // Deux situations, deux lettres : le lot est là, ou il arrive à une date
    // connue. Annoncer « c'est en ligne » pour un lot pas encore ouvert à la
    // vente ferait venir le client devant une étagère vide.
    const upcoming =
      typeof args.availableFrom === "number" && args.availableFrom > Date.now();
    const availableOn = args.availableFrom
      ? new Date(args.availableFrom).toLocaleDateString("fr-FR", {
          day: "numeric",
          month: "long",
          year: "numeric",
        })
      : null;

    // Un email par destinataire : la recherche rappelée est la sienne, et
    // personne ne découvre l'adresse des autres.
    for (const recipient of args.recipients) {
      const html = shell({
        preheader: upcoming
          ? `${args.title} arrive au dépôt${availableOn ? ` le ${availableOn}` : ""}.`
          : `${args.title} vient d'arriver au dépôt.`,
        heading: upcoming ? "Bientôt disponible" : "Ce que vous cherchez vient d'arriver",
        intro:
          `${recipient.name ? `Bonjour ${esc(recipient.name)},<br/><br/>` : ""}` +
          (upcoming
            ? `Nous aurons bientôt <strong>${esc(args.title)}</strong>, qui correspond à votre recherche.`
            : `<strong>${esc(args.title)}</strong> est en ligne dans la boutique.`),
        contentHtml:
          productImage(args.imageStorageId) +
          (upcoming && availableOn
            ? note("Disponible à partir du", availableOn)
            : "") +
          note("Votre recherche", recipient.wanted) +
          `<p style="margin:0 0 20px;font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.65;color:#3f3f46;">${esc(path)}<br/><strong>${esc(price)}</strong></p>` +
          button(
            `${appUrl()}/materiau/${args.materialId}`,
            upcoming ? "Voir la fiche du produit" : "Voir le produit",
          ) +
          `<p style="margin:0;font-family:Helvetica,Arial,sans-serif;font-size:13px;line-height:1.6;color:#71717a;">${
            upcoming
              ? "La fiche est déjà en ligne : vous pouvez la consulter dès maintenant et venir à partir de cette date."
              : "Les lots de réemploi partent vite et ne reviennent pas : premier arrivé, premier servi."
          }</p>`,
      });
      await resendSend(
        recipient.email,
        upcoming
          ? `Bientôt disponible — ${args.title}`
          : `Trouvé pour vous — ${args.title}`,
        html,
        FROM,
      );
    }
  },
});

/** Reçu d'une commande payée en ligne. */
export const sendOrderReceipt = internalAction({
  args: {
    to: v.string(),
    firstName: v.string(),
    reference: v.string(),
    title: v.string(),
    quantity: v.number(),
    unit: v.string(),
    amountCents: v.number(),
    depot: v.optional(v.string()),
    pickupLocation: v.optional(v.object({ name: v.string(), address: v.string() })),
  },
  handler: async (_ctx, args) => {
    const total = (args.amountCents / 100).toLocaleString("fr-FR", {
      style: "currency",
      currency: "EUR",
    });
    const html = shell({
      preheader: `Commande ${args.reference} confirmée.`,
      heading: "Merci pour votre commande",
      intro:
        `Bonjour ${esc(args.firstName)},<br/><br/>` +
        `Votre paiement est confirmé pour cet article de la commande <strong>${esc(args.reference)}</strong>. Attendez la notification « Prêt à retirer » avant de vous déplacer. Chaque retrait est suivi séparément dans votre espace client.`,
      contentHtml:
        `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 22px;border-collapse:collapse;font-family:Helvetica,Arial,sans-serif;font-size:14px;color:#3f3f46;">
          <tr><td style="padding:10px 0;border-bottom:1px solid #e3eff3;">${esc(args.title)}</td>
              <td align="right" style="padding:10px 0;border-bottom:1px solid #e3eff3;">${esc(`${args.quantity} ${args.unit}`)}</td></tr>
          <tr><td style="padding:10px 0;font-weight:700;color:#18181b;">Total payé</td>
              <td align="right" style="padding:10px 0;font-weight:700;color:#18181b;">${esc(total)}</td></tr>
        </table>` +
        note(
          "Retrait",
          args.pickupLocation
            ? `${args.pickupLocation.name} — ${args.pickupLocation.address}. Présentez la référence ${args.reference} à l'équipe, aux horaires d'ouverture.`
            : args.depot
              ? `Dépôt : ${args.depot}. Présentez la référence ${args.reference} à l'équipe, aux horaires d'ouverture.`
            : `Présentez la référence ${args.reference} à l'équipe, aux horaires d'ouverture du dépôt.`,
        ) +
        button(`${appUrl()}/mon-compte`, "Mon espace client"),
    });
    await resendSend(args.to, `Commande ${args.reference} confirmée`, html, FROM);
  },
});

/** Confirmation d'une réservation, réglée au retrait. */
export const sendReservationConfirmation = internalAction({
  args: {
    to: v.string(),
    firstName: v.string(),
    reference: v.string(),
    title: v.string(),
    quantity: v.number(),
    unit: v.string(),
    amountCents: v.number(),
    pickupLocation: v.object({ name: v.string(), address: v.string() }),
  },
  handler: async (_ctx, args) => {
    const total = (args.amountCents / 100).toLocaleString("fr-FR", {
      style: "currency",
      currency: "EUR",
    });
    const html = shell({
      preheader: `Réservation ${args.reference} enregistrée.`,
      heading: "Votre réservation est enregistrée",
      intro:
        `Bonjour ${esc(args.firstName)},<br/><br/>` +
        `Votre réservation <strong>${esc(args.reference)}</strong> est bien enregistrée. Le règlement se fait sur place, au retrait.`,
      contentHtml:
        `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 22px;border-collapse:collapse;font-family:Helvetica,Arial,sans-serif;font-size:14px;color:#3f3f46;">
          <tr><td style="padding:10px 0;border-bottom:1px solid #e3eff3;">${esc(args.title)}</td>
              <td align="right" style="padding:10px 0;border-bottom:1px solid #e3eff3;">${esc(`${args.quantity} ${args.unit}`)}</td></tr>
          <tr><td style="padding:10px 0;font-weight:700;color:#18181b;">Total à régler au retrait</td>
              <td align="right" style="padding:10px 0;font-weight:700;color:#18181b;">${esc(total)}</td></tr>
        </table>` +
        note(
          "Retrait",
          `${args.pickupLocation.name} — ${args.pickupLocation.address}. Présentez la référence ${args.reference} à l'équipe, aux horaires d'ouverture.`,
        ) +
        button(`${appUrl()}/mon-compte`, "Mon espace client"),
    });
    await resendSend(args.to, `Réservation ${args.reference} enregistrée`, html, FROM);
  },
});

/** L'équipe a répondu dans la messagerie : le client n'a pas à surveiller l'app. */
/** Équipe logistique prévenue de chaque nouvelle demande Meslogistic. */
const MESLOGISTIC_RECIPIENTS = ["m.iribarnegaray@eco-solidaire.fr", "l.charpentier@eco-solidaire.fr"];

export const sendMeslogisticNewRequest = internalAction({
  args: { reference: v.string(), title: v.string(), quantity: v.number(), unit: v.string(), customerName: v.string(), origin: v.string(), destination: v.string(), dueDate: v.optional(v.string()), source: v.string() },
  handler: async (_ctx, args) => {
    const due = args.dueDate ? new Date(`${args.dueDate}T12:00:00`).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Paris" }) : "Non renseignée";
    const url = (process.env.MESLOGISTIC_APP_URL ?? "https://meslogistic.groupemes.fr").replace(/\/$/, "");
    await resendSend(MESLOGISTIC_RECIPIENTS, `Nouvelle demande de navette ${args.reference} · échéance ${args.dueDate ? new Date(`${args.dueDate}T12:00:00`).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris" }) : "à définir"}`, shell({
      preheader: `${args.origin} → ${args.destination}`,
      heading: "Nouvelle demande de navette",
      intro: `Une demande <strong>${esc(args.reference)}</strong> vient d’arriver dans Meslogistic (${esc(args.source)}).`,
      contentHtml: note("Échéance · arrivée au plus tard", due)
        + note("Trajet", `${args.origin} → ${args.destination}`)
        + note("Objets", `${args.quantity} ${args.unit} · ${args.title}${args.customerName ? `\nClient / demandeur : ${args.customerName}` : ""}`)
        + button(url, "Ouvrir Meslogistic"),
    }), FROM);
  },
});

export const sendNewMessage = internalAction({
  args: {
    to: v.string(),
    name: v.optional(v.string()),
    materialTitle: v.string(),
    body: v.string(),
  },
  handler: async (_ctx, args) => {
    const html = shell({
      preheader: `Réponse de l'équipe à propos de ${args.materialTitle}.`,
      heading: "L'équipe vous a répondu",
      intro:
        `${args.name ? `Bonjour ${esc(args.name)},<br/><br/>` : ""}` +
        `À propos de <strong>${esc(args.materialTitle)}</strong> :`,
      contentHtml:
        note("Message de l'équipe", args.body) +
        button(`${appUrl()}/messagerie`, "Répondre dans ma messagerie"),
    });
    await resendSend(args.to, `Réponse de Bâtire — ${args.materialTitle}`, html, FROM);
  },
});

/** Accusé de réception d'une proposition de don. */
export const sendDonationReceived = internalAction({
  args: {
    to: v.string(),
    firstName: v.string(),
    reference: v.string(),
    title: v.string(),
    pickup: v.boolean(),
  },
  handler: async (_ctx, args) => {
    const html = shell({
      preheader: `Proposition ${args.reference} bien reçue.`,
      heading: "Votre proposition est bien arrivée",
      intro:
        `Bonjour ${esc(args.firstName)},<br/><br/>` +
        `Nous avons bien reçu <strong>${esc(args.title)}</strong> (${esc(args.reference)}). ` +
        `L'équipe l'étudie et vous répond par email.`,
      contentHtml:
        note(
          "Ce qui se passe ensuite",
          args.pickup
            ? "Si le don est accepté, nous vous recontactons pour convenir de l'enlèvement à l'adresse indiquée."
            : "Si le don est accepté, vous pourrez le déposer au dépôt pendant les horaires d'ouverture.",
        ) + button(`${appUrl()}/mon-compte?onglet=dons`, "Suivre mon don"),
    });
    await resendSend(args.to, `Proposition de don reçue — ${args.title}`, html, FROM);
  },
});

/**
 * Bienvenue à un donateur qui vient de créer son compte.
 *
 * Le compte ne suffit pas à déposer : il y a des documents à lire d'abord. Le
 * dire ici évite qu'une entreprise se présente au dépôt sans les connaître.
 */
export const sendDonorWelcome = internalAction({
  args: {
    to: v.string(),
    firstName: v.optional(v.string()),
    company: v.optional(v.string()),
  },
  handler: async (_ctx, args) => {
    const greeting = args.firstName?.trim() ? `Bonjour ${esc(args.firstName.trim())},` : "Bonjour,";
    const who = args.company?.trim()
      ? ` au nom de <strong>${esc(args.company.trim())}</strong>`
      : "";
    const html = shell({
      preheader: "Votre compte BâtiRe est créé — quelques documents à lire avant de déposer.",
      heading: "Votre compte BâtiRe est créé",
      intro:
        `${greeting}<br/><br/>` +
        `Votre compte est actif${who}. Vous pouvez dès maintenant consulter le catalogue, ` +
        `suivre vos dons et vos recherches depuis votre espace client.`,
      contentHtml:
        note(
          "Avant votre premier dépôt",
          "Des documents sont à consulter dans votre espace client, onglet « Documents » : " +
            "ils précisent les matériaux acceptés, l'état attendu et les conditions de dépôt. " +
            "Merci d'en prendre connaissance avant de nous apporter un premier lot.",
        ) +
        button(`${appUrl()}/mon-compte?onglet=documents`, "Consulter les documents") +
        `<p style="margin:0;font-family:Helvetica,Arial,sans-serif;font-size:13px;line-height:1.6;color:#71717a;">Une question ? Écrivez-nous depuis la messagerie de votre espace client.</p>`,
    });

    await resendSend(args.to, "Bienvenue sur BâtiRe — votre compte est créé", html, FROM);
  },
});


export const sendPickupReady = internalAction({
  args: { to: v.string(), reference: v.string(), title: v.string(), quantity: v.number(), unit: v.string(), location: v.object({ name: v.string(), address: v.string() }), hours: v.string(), availableFrom: v.optional(v.string()), lines: v.optional(v.array(v.string())) },
  handler: async (_ctx, args) => {
    const when = args.availableFrom ? ` à partir du <strong>${esc(args.availableFrom)}</strong>` : "";
    const content = args.lines && args.lines.length > 1 ? note(`${args.lines.length} articles`, args.lines.join("\n")) : note(args.title, `${args.quantity} ${args.unit}`);
    await resendSend(args.to, `Retrait ${args.reference} disponible${args.availableFrom ? ` le ${args.availableFrom}` : ""}`, shell({ preheader: "Votre retrait est disponible.", heading: "Votre retrait est prêt", intro: `Le retrait <strong>${esc(args.reference)}</strong> est disponible${when}.`, contentHtml: content + note(args.location.name, `${args.location.address}\nHoraires d’ouverture : ${args.hours}\nPrésentez la référence ${args.reference} à l’équipe.`) + button(`${appUrl()}/mon-compte`, "Voir mes retraits") }), FROM);
  },
});

/** Nos factures d'une commande payée par carte : un e-mail, un PDF par facture. */
export async function sendOrderInvoicesMail(args: { to: string; name: string; files: Array<{ number: string; issuerName: string; total: string; pdfBase64: string }> }) {
  const several = args.files.length > 1;
  const list = args.files.map(file => `<li style="margin:0 0 6px;">Facture <strong>${esc(file.number)}</strong> · ${esc(file.issuerName)} · ${esc(file.total)} TTC</li>`).join("");
  const html = shell({
    preheader: several ? `Vos ${args.files.length} factures BâtiRe.` : `Votre facture ${args.files[0]!.number}.`,
    heading: several ? "Vos factures" : "Votre facture",
    intro: `Bonjour${args.name ? ` ${esc(args.name)}` : ""},<br/><br/>Merci pour votre achat. Vous trouverez ci-joint ${several ? "vos factures acquittées" : "votre facture acquittée"} :`,
    contentHtml: `<ul style="margin:0 0 22px;padding-left:18px;font-family:Helvetica,Arial,sans-serif;font-size:14px;color:#3f3f46;">${list}</ul>` + button(`${appUrl()}/mon-compte?onglet=commandes`, "Suivre ma commande"),
  });
  return await resendSend(args.to, several ? "Vos factures BâtiRe" : `Facture ${args.files[0]!.number} — ${args.files[0]!.issuerName}`, html, FROM, args.files.map(file => ({ filename: `${file.number}.pdf`, content: file.pdfBase64 })));
}

/** Lien d'avis Google du Comptoir C (variable d'environnement pour le lien direct « rédiger un avis »). */
const DEFAULT_GOOGLE_REVIEW_URL = "https://share.google/1PUY2ud2Oxcsnfped";

/** Demande gagnée : on remercie le client et on l'invite à laisser un avis Google. */
export const sendSatisfactionRequest = internalAction({
  args: { to: v.string(), firstName: v.string(), reference: v.string() },
  handler: async (_ctx, args) => {
    const reviewUrl = process.env.BATIRE_GOOGLE_REVIEW_URL?.trim() || DEFAULT_GOOGLE_REVIEW_URL;
    await resendSend(args.to, "Votre avis compte pour nous", shell({
      preheader: "Une minute pour nous dire comment s'est passé votre retrait ?",
      heading: "Merci pour votre achat !",
      intro: `Bonjour ${esc(args.firstName)},<br/><br/>Votre commande <strong>${esc(args.reference)}</strong> vous a été remise. Votre retour nous aide à faire connaître le réemploi des matériaux : pouvez-vous prendre une minute pour donner votre avis sur Google ?`,
      contentHtml: `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;"><tr><td align="center" style="padding:0 0 10px;font-size:28px;letter-spacing:4px;color:#f5b301;">&#9733;&#9733;&#9733;&#9733;&#9733;</td></tr><tr><td align="center">${button(reviewUrl, "Donner mon avis sur Google")}</td></tr></table>`
        + note("Une remarque ?", "Si quelque chose ne s'est pas bien passé, dites-le-nous aussi : chaque retour est lu par l'équipe du Comptoir C."),
    }), FROM);
  },
});

/** Équipe Bâtire prévenue de chaque nouvelle demande (achat, réservation, devis de livraison). */
const BATIRE_TEAM_RECIPIENTS = ["mobilierpro@eco-solidaire.fr", "materiosol@eco-solidaire.fr"];

export const sendTeamNewRequest = internalAction({
  args: {
    kind: v.string(),
    reference: v.string(),
    customer: v.object({ name: v.string(), email: v.string(), phone: v.optional(v.string()), company: v.optional(v.string()) }),
    lines: v.array(v.object({ title: v.string(), quantity: v.number(), unit: v.string(), amountCents: v.optional(v.number()) })),
    totalCents: v.optional(v.number()),
    payment: v.optional(v.string()),
    fulfillment: v.optional(v.string()),
    crmPath: v.string(),
  },
  handler: async (_ctx, args) => {
    const money = (cents: number) => (cents / 100).toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
    const rows = args.lines.map(line => `<tr><td style="padding:8px 0;border-bottom:1px solid #e3eff3;">${esc(line.title)}</td><td align="right" style="padding:8px 0;border-bottom:1px solid #e3eff3;white-space:nowrap;">${esc(`${line.quantity} ${line.unit}`)}${line.amountCents !== undefined ? ` · ${esc(money(line.amountCents))}` : ""}</td></tr>`).join("");
    const total = args.totalCents !== undefined ? `<tr><td style="padding:10px 0;font-weight:700;color:#18181b;">Total TTC</td><td align="right" style="padding:10px 0;font-weight:700;color:#18181b;">${esc(money(args.totalCents))}</td></tr>` : "";
    const client = [args.customer.company, args.customer.name, args.customer.email, args.customer.phone].filter(Boolean).map(value => esc(value!)).join("<br/>");
    await resendSend(BATIRE_TEAM_RECIPIENTS, `Nouvelle demande Bâtire ${args.reference} · ${args.kind}`, shell({
      preheader: `${args.customer.name} · ${args.lines.length} article${args.lines.length > 1 ? "s" : ""}`,
      heading: `Nouvelle demande ${args.reference}`,
      intro: `<strong>${esc(args.kind)}</strong>${args.fulfillment ? `<br/>${esc(args.fulfillment)}` : ""}${args.payment ? `<br/>Paiement : ${esc(args.payment)}` : ""}`,
      contentHtml: `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 22px;border-collapse:collapse;font-family:Helvetica,Arial,sans-serif;font-size:14px;color:#3f3f46;">${rows}${total}</table>`
        + note("Client", client)
        + button(`${appUrl()}${args.crmPath}`, "Ouvrir dans le CRM"),
    }), FROM);
  },
});

/** Remboursement effectué depuis le CRM : le client reçoit le montant, le moyen et le motif. */
export const sendRefundNotice = internalAction({
  args: { to: v.string(), firstName: v.string(), reference: v.string(), title: v.string(), amountCents: v.number(), method: v.union(v.literal("card"), v.literal("cash"), v.literal("bank_transfer")), reason: v.optional(v.string()) },
  handler: async (_ctx, args) => {
    const amount = (args.amountCents / 100).toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
    const how = args.method === "card" ? "Le montant est recrédité sur la carte utilisée pour le paiement (comptez quelques jours selon votre banque)." : args.method === "cash" ? "Le remboursement vous est remis en espèces." : "Le remboursement vous est versé par virement.";
    await resendSend(args.to, `Remboursement de votre demande ${args.reference}`, shell({
      preheader: `${amount} remboursés.`,
      heading: "Votre remboursement",
      intro: `Bonjour ${esc(args.firstName)},<br/><br/>Nous vous remboursons <strong>${esc(amount)}</strong> pour « ${esc(args.title)} » (demande <strong>${esc(args.reference)}</strong>). ${how}`,
      contentHtml: (args.reason ? note("Motif du remboursement", esc(args.reason)) : "") + button(`${appUrl()}/mon-compte?onglet=commandes`, "Mon espace client"),
    }), FROM);
  },
});

export const sendOfflineCartConfirmation = internalAction({
  args: { to: v.string(), reference: v.string(), paymentMethod: v.union(v.literal("cash"), v.literal("bank_transfer")), amountCents: v.number() },
  handler: async (_ctx, args) => {
    const transfer = args.paymentMethod === "bank_transfer";
    const amount = (args.amountCents / 100).toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
    const instructions = transfer
      ? `Coordonnées bancaires à confirmer : titulaire [À RENSEIGNER] · IBAN [À RENSEIGNER] · BIC [À RENSEIGNER]. Ne procédez pas au virement avant réception des coordonnées définitives. Référence à rappeler : ${args.reference}.`
      : "Le paiement en espèces sera effectué au point de retrait. Attendez la confirmation que votre retrait est prêt avant de vous déplacer.";
    await resendSend(args.to, `Demande ${args.reference} enregistrée`, shell({ preheader: "Votre demande a été enregistrée.", heading: "Votre demande est enregistrée", intro: `Votre demande <strong>${esc(args.reference)}</strong> de ${esc(amount)} est en attente de paiement.`, contentHtml: note(transfer ? "Virement bancaire" : "Paiement en espèces", instructions) + button(`${appUrl()}/mon-compte?onglet=commandes`, "Suivre ma commande") }), FROM);
  },
});


/**
 * Le code en très gros, sélectionnable d'un seul geste (`user-select:all`) :
 * aucun client mail n'exécute de script, la copie directe se fait sur la page
 * ouverte par le bouton « Copier le code ».
 */
function promoCodeBlock(code: string, amount: string) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 18px;border-collapse:separate;">
    <tr><td align="center" style="padding:22px 16px;background:#f3f9fb;border:3px dashed ${BRAND};border-radius:18px;">
      <p style="margin:0 0 8px;font-family:Helvetica,Arial,sans-serif;font-size:12px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:${BRAND_DARK};">Votre code promo · ${esc(amount)}</p>
      <p style="margin:0;font-family:'Courier New',Courier,monospace;font-size:34px;line-height:1.15;font-weight:900;letter-spacing:.08em;color:#18181b;-webkit-user-select:all;user-select:all;word-break:break-all;">${esc(code)}</p>
    </td></tr>
  </table>`;
}

export const sendPromoCode = internalAction({
  args: { to: v.string(), firstName: v.string(), code: v.string(), kind: v.union(v.literal("amount"), v.literal("percent")), value: v.number(), reason: v.optional(v.string()), expiresAt: v.optional(v.number()) },
  handler: async (_ctx, args) => {
    const amount = args.kind === "percent" ? `${args.value} %` : (args.value / 100).toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
    const until = args.expiresAt ? `Valable jusqu’au ${new Date(args.expiresAt).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Paris" })}, ` : "";
    const hello = args.firstName ? `Bonjour ${esc(args.firstName)}, voici` : "Voici";
    await resendSend(args.to, `Votre code promo BâtiRe : ${amount} de remise`, shell({
      preheader: `Code ${args.code} : ${amount} de remise.`,
      heading: `${amount} de remise sur votre prochaine commande`,
      intro: `${hello} un code promo de <strong>${esc(amount)}</strong>${args.reason ? ` (${esc(args.reason)})` : ""}.`,
      contentHtml: promoCodeBlock(args.code, amount)
        + `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;"><tr><td align="center">${button(`${appUrl()}/code-promo/${encodeURIComponent(args.code)}`, "Copier le code")}</td></tr></table>`
        + note("Comment l’utiliser", `${until}utilisable une fois dans votre panier BâtiRe (hors frais de transfert) : le bouton « Copier le code » l’applique directement à votre panier. Vous pouvez aussi le présenter en boutique.`),
    }), FROM);
  },
});


/**
 * Devis ou facture envoyé au client, PDF en pièce jointe. Fonction simple
 * (pas une action) : l'action qui l'appelle vérifie les droits et trace l'envoi.
 */
/** Facture Stripe d'une demande réglée : PDF Stripe joint et lien vers la facture en ligne. */
export async function sendStripeInvoiceMail(args: { to: string; name: string; number: string; issuerName: string; total: string; paidOn: string; method: string; url?: string; pdfBase64?: string }) {
  const html = shell({
    preheader: `Votre facture ${args.number} — ${args.total}`,
    heading: "Votre facture",
    intro: `Bonjour${args.name ? ` ${esc(args.name)}` : ""},<br/><br/>Merci pour votre achat. Veuillez trouver ${args.pdfBase64 ? "ci-joint" : "ci-dessous"} la facture <strong>${esc(args.number)}</strong> émise par <strong>${esc(args.issuerName)}</strong>, d’un montant de <strong>${esc(args.total)}</strong>.`,
    contentHtml: note("Statut", `Payée le ${args.paidOn} · ${args.method}.`)
      + (args.url ? button(args.url, "Voir la facture en ligne") : ""),
  });
  return await resendSend(args.to, `Facture ${args.number} — ${args.issuerName}`, html, FROM, args.pdfBase64 ? [{ filename: `Facture-${args.number}.pdf`, content: args.pdfBase64 }] : undefined);
}

export async function sendBillingDocMail(args: { to: string; name: string; type: "devis" | "facture"; number: string; issuerName: string; total: string; until?: string; message?: string; pdfBase64: string }) {
  const label = args.type === "devis" ? "devis" : "facture";
  const html = shell({
    preheader: `Votre ${label} ${args.number} — ${args.total}`,
    heading: args.type === "devis" ? "Votre devis" : "Votre facture",
    intro: `Bonjour${args.name ? ` ${esc(args.name)}` : ""},<br/><br/>Veuillez trouver ci-joint ${args.type === "devis" ? "le devis" : "la facture"} <strong>${esc(args.number)}</strong> émis${args.type === "devis" ? "" : "e"} par <strong>${esc(args.issuerName)}</strong>, d’un montant de <strong>${esc(args.total)}</strong>.`,
    contentHtml: (args.message ? note("Message", args.message) : "")
      + note(args.type === "devis" ? "Validité" : "Échéance", args.until ? `${args.type === "devis" ? "Devis valable jusqu’au" : "À régler au plus tard le"} ${args.until}.` : "Voir le document joint.")
      + (args.type === "devis" ? `<p style="margin:0 0 18px;font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:1.6;color:#3f3f46;">Pour l’accepter, renvoyez-le daté et signé avec la mention « Bon pour accord ».</p>` : ""),
  });
  return await resendSend(args.to, `${args.type === "devis" ? "Devis" : "Facture"} ${args.number} — ${args.issuerName}`, html, FROM, [{ filename: `${args.number}.pdf`, content: args.pdfBase64 }]);
}
