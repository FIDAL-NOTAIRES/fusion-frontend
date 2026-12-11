// FUSION — /api/dossier — ROUTE UNIQUE DE LA PERSISTANCE
//
// Une seule fonction à actions, sur le modèle de MARTEAU api/dossier.js : le
// plan Hobby plafonne à DOUZE fonctions par déploiement, on ne les dépense pas
// une par route. FUSION en est à DEUX (redpar, dossier).
//
// Pourquoi une base et non un JSON de navigateur : le découpage d'une société
// en unités foncières se valide en plusieurs fois, groupe par groupe, sur des
// jours. Un rafraîchissement ne doit rien perdre, et le dossier doit se rouvrir
// depuis n'importe quel poste. Les contours sont stockés tels que REDPAR les a
// servis : la réouverture ne repasse ni par REDPAR ni par Etalab.
//
// RÈGLE : un dossier existant n'est JAMAIS écrasé par un rechargement REDPAR
// implicite. Seule l'action `initialiser` (bouton explicite côté écran) repart
// du relevé et efface le découpage — et elle le journalise.
//
// ---------------------------------------------------------------------
// SURFACE D'APPEL
//
//   GET  /api/dossier?liste=1            → dossiers enregistrés (siren, dénomination, comptes, dates)
//   GET  /api/dossier?liste=1 renvoie aussi, par dossier, les accords du notaire en attente (liste commune, 21/11/2026)
//   GET  /api/dossier?siren=123456789    → un dossier complet : groupes, parcelles avec contours, etat
//
//   POST /api/dossier  { action, siren, ... }
//     initialiser { siren, denomination, millesime, etat }        → crée ou vide le dossier
//     parcelles   { siren, parcelles:[{idu, props, contour, groupe}] } → ajoute un lot (≤ 500)
//     groupes     { siren, groupes:[{numero, manuel, idus[]}], etat } → réécrit le découpage
//     renumeroter { siren, concordance:[{ancien, nouveau}] }        → renumérotation complète (géographique)
//     drive       { siren, dossier?:{...}, groupes?:[{numero, drive}] } → identifiants Drive
//     document    { siren, document:{drive_id, groupe, nom, type, …} }  → dépôt ou requalification d'une pièce
//     journal     { siren, quoi, detail }                          → trace libre
//
// Toutes les tables portent le préfixe fusion_ : base partagée avec MATRICE,
// MARTEAU et PARTAGE AMIABLE.

import { neon } from '@neondatabase/serverless';
import { verifierPersonne } from './_acces.js';

let _sql;
function db() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL absente — la fonction ne peut pas servir');
  _sql ??= neon(process.env.DATABASE_URL);
  return _sql;
}

const LOT_MAX = 500;

function sirenPropre(v) {
  const s = String(v || '').replace(/\s+/g, '');
  return /^\d{9}$/.test(s) ? s : null;
}

async function dossierParSiren(sql, siren) {
  const [d] = await sql`SELECT id, siren, denomination, millesime, etat, drive, cree_le, modifie_le FROM fusion_dossier WHERE siren = ${siren}`;
  return d || null;
}

async function journaliser(sql, dossierId, quoi, detail = {}) {
  await sql`INSERT INTO fusion_journal (dossier_id, quoi, detail) VALUES (${dossierId}, ${quoi}, ${JSON.stringify(detail)}::jsonb)`;
}

// ---- GET ----
async function lister(res) {
  const sql = db();
  const lignes = await sql`
    SELECT d.siren, d.denomination, d.millesime, d.cree_le, d.modifie_le,
           (SELECT count(*) FROM fusion_groupe   g WHERE g.dossier_id = d.id)::int AS groupes,
           (SELECT count(*) FROM fusion_groupe   g WHERE g.dossier_id = d.id AND g.manuel)::int AS groupes_manuels,
           (SELECT count(*) FROM fusion_parcelle p WHERE p.dossier_id = d.id)::int AS parcelles,
           (SELECT count(*) FROM fusion_parcelle p WHERE p.dossier_id = d.id AND p.contour IS NOT NULL)::int AS avec_contour
           , d.etat->'compteur'->'accords' AS accords, d.etat->'charge' AS charge
    FROM fusion_dossier d
    ORDER BY d.modifie_le DESC`;
  // Liste commune des accords en attente (21/11/2026, JFD) : toutes les demandes d'accord du notaire encore sans réponse,
  // tous dossiers confondus. L'état complet du compteur ne sort pas d'ici : seulement ce que la liste affiche.
  const dossiers = lignes.map((l) => {
    const { accords, charge, ...reste } = l;
    const c = charge && typeof charge === 'object' ? charge : {};
    const attente = Object.entries(accords && typeof accords === 'object' ? accords : {})
      .filter(([, a]) => a && a.statut === 'demande')
      .map(([cle, a]) => ({ cle, groupe: a.groupe || null, le: a.le || null, relance_le: a.relanceLe || null, pourcentage: a.pc == null ? null : a.pc, par: a.par || null }));
    return { ...reste, kivia: c.kivia || null, associe: c.associe ? { nom: c.associe.nom || null, initiales: c.associe.initiales || null, courriel: c.associe.courriel || null } : null, accords_attente: attente };
  });
  return res.status(200).json({ dossiers });
}

async function charger(res, siren) {
  const sql = db();
  const d = await dossierParSiren(sql, siren);
  if (!d) return res.status(404).json({ erreur: 'Aucun dossier FUSION pour ce SIREN', siren });
  const groupes = await sql`SELECT numero, manuel, drive FROM fusion_groupe WHERE dossier_id = ${d.id} ORDER BY numero`;
  const parcelles = await sql`SELECT idu, props, contour, groupe FROM fusion_parcelle WHERE dossier_id = ${d.id} ORDER BY idu`;
  const documents = await sql`SELECT id, groupe, drive_id, drive_parent, nom, nom_origine, type, code, piece, date_doc, date_sure, empreinte, taille, mime, couche_texte, statut, lecture, depose_le
                              FROM fusion_document WHERE dossier_id = ${d.id} ORDER BY groupe, nom`;
  const journal = await sql`SELECT quand, quoi, detail FROM fusion_journal WHERE dossier_id = ${d.id} ORDER BY quand DESC LIMIT 50`;
  return res.status(200).json({
    dossier: { siren: d.siren, denomination: d.denomination, millesime: d.millesime, etat: d.etat, drive: d.drive || {}, cree_le: d.cree_le, modifie_le: d.modifie_le },
    groupes, parcelles, documents, journal,
  });
}

// ---- POST ----
async function initialiser(res, corps) {
  const sql = db();
  const siren = sirenPropre(corps.siren);
  if (!siren) return res.status(400).json({ erreur: 'siren invalide' });
  const etat = corps.etat && typeof corps.etat === 'object' ? corps.etat : {};
  const existant = await dossierParSiren(sql, siren);
  let id;
  if (existant) {
    id = existant.id;
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM fusion_groupe WHERE dossier_id = ${id} AND manuel`;
    await sql.transaction([
      sql`DELETE FROM fusion_parcelle WHERE dossier_id = ${id}`,
      sql`DELETE FROM fusion_groupe WHERE dossier_id = ${id}`,
      sql`UPDATE fusion_dossier SET denomination = COALESCE(${corps.denomination || null}, denomination),
                                   millesime = COALESCE(${corps.millesime || null}, millesime),
                                   etat = ${JSON.stringify(etat)}::jsonb, modifie_le = now()
           WHERE id = ${id}`,
    ]);
    await journaliser(sql, id, 'reinitialisation', { groupes_manuels_perdus: n, millesime: corps.millesime || null });
  } else {
    const [d] = await sql`INSERT INTO fusion_dossier (siren, denomination, millesime, etat)
                          VALUES (${siren}, ${corps.denomination || null}, ${corps.millesime || null}, ${JSON.stringify(etat)}::jsonb)
                          RETURNING id`;
    id = d.id;
    await journaliser(sql, id, 'ouverture', { denomination: corps.denomination || null, millesime: corps.millesime || null });
  }
  return res.status(200).json({ ok: true, siren, cree: !existant });
}

async function parcelles(res, corps) {
  const sql = db();
  const siren = sirenPropre(corps.siren);
  if (!siren) return res.status(400).json({ erreur: 'siren invalide' });
  const lot = Array.isArray(corps.parcelles) ? corps.parcelles : [];
  if (!lot.length) return res.status(400).json({ erreur: 'parcelles vide' });
  if (lot.length > LOT_MAX) return res.status(413).json({ erreur: `lot trop gros (${lot.length} > ${LOT_MAX})` });
  const d = await dossierParSiren(sql, siren);
  if (!d) return res.status(404).json({ erreur: 'dossier inconnu — appeler initialiser d’abord' });
  const lignes = lot
    .filter((p) => p && typeof p.idu === 'string' && p.idu.length === 14)
    .map((p) => ({ idu: p.idu, props: p.props || {}, contour: p.contour || null, groupe: Number.isInteger(p.groupe) ? p.groupe : null }));
  await sql`
    INSERT INTO fusion_parcelle (dossier_id, idu, props, contour, groupe)
    SELECT ${d.id}, x.idu, x.props, x.contour, x.groupe
    FROM jsonb_to_recordset(${JSON.stringify(lignes)}::jsonb) AS x(idu text, props jsonb, contour jsonb, groupe integer)
    ON CONFLICT (dossier_id, idu) DO UPDATE SET props = EXCLUDED.props, contour = EXCLUDED.contour, groupe = EXCLUDED.groupe`;
  return res.status(200).json({ ok: true, inserees: lignes.length });
}

async function groupes(res, corps) {
  const sql = db();
  const siren = sirenPropre(corps.siren);
  if (!siren) return res.status(400).json({ erreur: 'siren invalide' });
  const liste = Array.isArray(corps.groupes) ? corps.groupes : [];
  const d = await dossierParSiren(sql, siren);
  if (!d) return res.status(404).json({ erreur: 'dossier inconnu — appeler initialiser d’abord' });

  const lignesGroupes = liste
    .filter((g) => Number.isInteger(g.numero))
    .map((g) => ({ numero: g.numero, manuel: Boolean(g.manuel) }));
  const appartenance = [];
  liste.forEach((g) => (g.idus || []).forEach((idu) => appartenance.push({ idu, groupe: g.numero })));

  const etat = corps.etat && typeof corps.etat === 'object' ? corps.etat : d.etat;
  // les identifiants Drive déjà connus survivent à la réécriture du découpage
  const anciens = await sql`SELECT numero, drive FROM fusion_groupe WHERE dossier_id = ${d.id}`;
  const driveParNumero = new Map(anciens.map((g) => [g.numero, g.drive || {}]));
  const lignesAvecDrive = lignesGroupes.map((g) => ({ ...g, drive: driveParNumero.get(g.numero) || {} }));
  await sql.transaction([
    sql`DELETE FROM fusion_groupe WHERE dossier_id = ${d.id}`,
    sql`INSERT INTO fusion_groupe (dossier_id, numero, manuel, drive)
        SELECT ${d.id}, x.numero, x.manuel, x.drive
        FROM jsonb_to_recordset(${JSON.stringify(lignesAvecDrive)}::jsonb) AS x(numero integer, manuel boolean, drive jsonb)`,
    sql`UPDATE fusion_parcelle SET groupe = NULL WHERE dossier_id = ${d.id}`,
    sql`UPDATE fusion_parcelle p SET groupe = x.groupe
        FROM jsonb_to_recordset(${JSON.stringify(appartenance)}::jsonb) AS x(idu text, groupe integer)
        WHERE p.dossier_id = ${d.id} AND p.idu = x.idu`,
    sql`UPDATE fusion_dossier SET etat = jsonb_strip_nulls(etat || ${JSON.stringify(etat)}::jsonb), modifie_le = now() WHERE id = ${d.id}`,
  ]);
  if (corps.quoi) await journaliser(sql, d.id, String(corps.quoi), corps.detail || {});
  return res.status(200).json({ ok: true, groupes: lignesGroupes.length, parcelles: appartenance.length });
}

// Renumérotation complète : ancien → nouveau sur groupes, parcelles et documents,
// en une transaction, avec le tableau de concordance au journal. Les fichiers
// Drive sont renommés PAR LE NAVIGATEUR (il détient le jeton) ; ici on ne
// touche qu'à la base. Passage par des numéros négatifs pour éviter toute
// collision de clé pendant la permutation.
async function renumeroter(res, corps) {
  const sql = db();
  const siren = sirenPropre(corps.siren);
  if (!siren) return res.status(400).json({ erreur: 'siren invalide' });
  const conc = Array.isArray(corps.concordance) ? corps.concordance.filter((c) => Number.isInteger(c.ancien) && Number.isInteger(c.nouveau)) : [];
  if (!conc.length) return res.status(400).json({ erreur: 'concordance vide' });
  const d = await dossierParSiren(sql, siren);
  if (!d) return res.status(404).json({ erreur: 'dossier inconnu' });
  const j = JSON.stringify(conc);
  await sql.transaction([
    sql`UPDATE fusion_groupe g SET numero = -x.nouveau FROM jsonb_to_recordset(${j}::jsonb) AS x(ancien integer, nouveau integer) WHERE g.dossier_id = ${d.id} AND g.numero = x.ancien`,
    sql`UPDATE fusion_parcelle p SET groupe = -x.nouveau FROM jsonb_to_recordset(${j}::jsonb) AS x(ancien integer, nouveau integer) WHERE p.dossier_id = ${d.id} AND p.groupe = x.ancien`,
    sql`UPDATE fusion_document doc SET groupe = -x.nouveau FROM jsonb_to_recordset(${j}::jsonb) AS x(ancien integer, nouveau integer) WHERE doc.dossier_id = ${d.id} AND doc.groupe = x.ancien`,
    sql`UPDATE fusion_groupe SET numero = -numero WHERE dossier_id = ${d.id} AND numero < 0`,
    sql`UPDATE fusion_parcelle SET groupe = -groupe WHERE dossier_id = ${d.id} AND groupe < 0`,
    sql`UPDATE fusion_document SET groupe = -groupe WHERE dossier_id = ${d.id} AND groupe < 0`,
    sql`UPDATE fusion_dossier SET etat = etat || ${JSON.stringify({ numerotation_definitive: new Date().toISOString() })}::jsonb, modifie_le = now() WHERE id = ${d.id}`,
  ]);
  await journaliser(sql, d.id, 'renumerotation', { concordance: conc, ordre: corps.ordre || 'SPF > commune > section' });
  return res.status(200).json({ ok: true, groupes: conc.length });
}

async function drive(res, corps) {
  const sql = db();
  const siren = sirenPropre(corps.siren);
  if (!siren) return res.status(400).json({ erreur: 'siren invalide' });
  const d = await dossierParSiren(sql, siren);
  if (!d) return res.status(404).json({ erreur: 'dossier inconnu' });
  const requetes = [];
  if (corps.dossier && typeof corps.dossier === 'object') {
    requetes.push(sql`UPDATE fusion_dossier SET drive = drive || ${JSON.stringify(corps.dossier)}::jsonb, modifie_le = now() WHERE id = ${d.id}`);
  }
  const groupes = Array.isArray(corps.groupes) ? corps.groupes.filter((g) => Number.isInteger(g.numero) && g.drive && typeof g.drive === 'object') : [];
  if (groupes.length) {
    requetes.push(sql`UPDATE fusion_groupe g SET drive = g.drive || x.drive
                      FROM jsonb_to_recordset(${JSON.stringify(groupes)}::jsonb) AS x(numero integer, drive jsonb)
                      WHERE g.dossier_id = ${d.id} AND g.numero = x.numero`);
  }
  if (!requetes.length) return res.status(400).json({ erreur: 'rien à enregistrer' });
  await sql.transaction(requetes);
  if (corps.dossier && corps.dossier.societe) await journaliser(sql, d.id, 'drive-cree', { societe: corps.dossier.societe, nom: corps.dossier.nom || null });
  return res.status(200).json({ ok: true, groupes: groupes.length });
}

async function document(res, corps) {
  const sql = db();
  const siren = sirenPropre(corps.siren);
  if (!siren) return res.status(400).json({ erreur: 'siren invalide' });
  const doc = corps.document;
  if (!doc || !doc.drive_id || !Number.isInteger(doc.groupe) || !doc.nom || !doc.type) return res.status(400).json({ erreur: 'document incomplet (drive_id, groupe, nom, type)' });
  const d = await dossierParSiren(sql, siren);
  if (!d) return res.status(404).json({ erreur: 'dossier inconnu' });
  const [existant] = await sql`SELECT id, nom, type, groupe FROM fusion_document WHERE drive_id = ${doc.drive_id}`;
  const [r] = await sql`
    INSERT INTO fusion_document (dossier_id, groupe, drive_id, drive_parent, nom, nom_origine, type, code, piece, date_doc, date_sure, empreinte, taille, mime, couche_texte, statut, lecture)
    VALUES (${d.id}, ${doc.groupe}, ${doc.drive_id}, ${doc.drive_parent || null}, ${doc.nom}, ${doc.nom_origine || null}, ${doc.type}, ${doc.code || null}, ${doc.piece || null},
            ${doc.date_doc || null}, ${Boolean(doc.date_sure)}, ${doc.empreinte || null}, ${Number.isInteger(doc.taille) ? doc.taille : null}, ${doc.mime || null},
            ${typeof doc.couche_texte === 'boolean' ? doc.couche_texte : null}, ${doc.statut || 'depose'}, ${JSON.stringify(doc.lecture && typeof doc.lecture === 'object' ? doc.lecture : {})}::jsonb)
    ON CONFLICT (drive_id) DO UPDATE SET
      groupe = EXCLUDED.groupe, drive_parent = EXCLUDED.drive_parent, nom = EXCLUDED.nom, type = EXCLUDED.type, code = EXCLUDED.code, piece = EXCLUDED.piece,
      date_doc = EXCLUDED.date_doc, date_sure = EXCLUDED.date_sure, statut = EXCLUDED.statut,
      lecture = CASE WHEN EXCLUDED.lecture = '{}'::jsonb THEN fusion_document.lecture ELSE EXCLUDED.lecture END, modifie_le = now()
    RETURNING id`;
  await journaliser(sql, d.id, existant ? 'requalification' : 'depot',
    existant ? { document: r.id, groupe: doc.groupe, ancien_nom: existant.nom, nouveau_nom: doc.nom, ancien_type: existant.type, nouveau_type: doc.type }
             : { document: r.id, groupe: doc.groupe, nom: doc.nom, nom_origine: doc.nom_origine || null, type: doc.type, drive_id: doc.drive_id });
  return res.status(200).json({ ok: true, id: r.id, cree: !existant });
}

async function journal(res, corps) {
  const sql = db();
  const siren = sirenPropre(corps.siren);
  if (!siren || !corps.quoi) return res.status(400).json({ erreur: 'siren et quoi requis' });
  const d = await dossierParSiren(sql, siren);
  if (!d) return res.status(404).json({ erreur: 'dossier inconnu' });
  await journaliser(sql, d.id, String(corps.quoi), corps.detail || {});
  return res.status(200).json({ ok: true });
}

// ---- synthèse d'équipe du jeudi (10/12/2026, arbitrage de JFD du 08/12) ----
// GET /api/dossier?synthese=1&associe=<initiales ou nom>&cle=<FUSION_CLE_SYNTHESE> : même forme que MARTEAU et VITIS,
// lue par la tâche planifiée du jeudi (hors connexion CARNET, avec sa clé). Chiffres tirés du résumé que la page garde
// avec le dossier (etat.synthese) ; personnes tirées de etat.charge (associé, collaborateur, 2e collaborateur, avec courriels).
// 11/12/2026 : complété par l'état de nuit recalculé par le serveur (etatDeNuit ci-dessous).
const sansAccent = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const plur = (n, s, p) => n + ' ' + (n > 1 ? p : s);
// 11/12/2026 (arbitrage de JFD du 10/12, voie « allégée » retenue le 11/12) — ce qui ne dépend que de l'état enregistré est
// RECALCULÉ PAR LE SERVEUR à chaque lecture (donc frais la nuit du jeudi, sans rouvrir le dossier) : pièces demandées encore
// sans réponse (et depuis quand), accords du notaire en attente. Le pourcentage du compteur et les divergences, qui exigent
// les lectures faites par la page, restent ceux de la dernière ouverture, avec leur date. Plus de « dossier à rouvrir ».
const JOUR_MS = 86400000;
const jourFr = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : String(d.getUTCDate()).padStart(2, '0') + '/' + String(d.getUTCMonth() + 1).padStart(2, '0'); };
function etatDeNuit(pieces, compteur, maintenant) {
  const P = pieces && typeof pieces === 'object' ? Object.values(pieces) : [];
  const dem = P.filter((e) => e && e.etat === 'demandee');
  const dates = dem.map((e) => Date.parse(e.le || '')).filter((t) => !isNaN(t));
  const plusAncienne = dates.length ? Math.floor((maintenant - Math.min(...dates)) / JOUR_MS) : null;
  const acc = compteur && compteur.accords && typeof compteur.accords === 'object' ? Object.values(compteur.accords) : [];
  return { demandees: dem.length, plus_ancienne_j: plusAncienne, relancees: dem.filter((e) => (e.relances || 0) > 0).length,
    accords: acc.filter((x) => x && x.statut === 'demande').length };
}
async function synthese(res, q) {
  const attendu = String(process.env.FUSION_CLE_SYNTHESE || '');
  if (attendu.length < 24) return res.status(503).json({ erreur: 'synthèse fermée : FUSION_CLE_SYNTHESE absente sur le projet (24 caractères au moins)' });
  if (String(q.cle || '') !== attendu) return res.status(403).json({ erreur: 'clé de synthèse refusée' });
  const associe = String(q.associe || '').trim();
  if (!associe) return res.status(400).json({ erreur: 'associe requis (initiales ou nom)' });
  const a = sansAccent(associe);
  const sql = db();
  const lignes = await sql`SELECT siren, denomination, etat->'charge' AS charge, etat->'synthese' AS synthese, etat->'pieces' AS pieces, etat->'compteur' AS compteur FROM fusion_dossier ORDER BY denomination`;
  const maintenant = Date.now();
  const estAssocie = (p) => p && [p.initiales, p.nom].some((x) => sansAccent(x) === a || (x && sansAccent(x).split(' ').includes(a)));
  const base = String(process.env.FUSION_URL || 'https://fusion-three-kappa.vercel.app').replace(/\/+$/, '');
  const parCollab = new Map(); let pAssocie = null, n = 0;
  for (const d of lignes) {
    const ch = d.charge && typeof d.charge === 'object' ? d.charge : {};
    if (!estAssocie(ch.associe)) continue;
    n++; pAssocie = pAssocie || ch.associe;
    const s = d.synthese && typeof d.synthese === 'object' ? d.synthese : null;
    const nuit = etatDeNuit(d.pieces, d.compteur, maintenant);
    // date du compteur : mentionnée dès que la dernière ouverture n'est pas du jour même
    const au = s && s.le && maintenant - Date.parse(s.le) > JOUR_MS ? ' (au ' + jourFr(s.le) + ')' : '';
    const m = [];
    if (!s) m.push('compteur non encore calculé');
    else {
      if (s.analyse && s.pc != null) m.push('justificatifs à ' + s.pc + ' %' + au);
      if (s.grave) m.push(plur(s.grave, 'divergence grave', 'divergences graves') + au);
      if (s.pieces_client) m.push(plur(s.pieces_client, 'pièce à obtenir', 'pièces à obtenir'));
    }
    if (nuit.demandees) m.push(plur(nuit.demandees, 'pièce demandée sans réponse', 'pièces demandées sans réponse') + (nuit.plus_ancienne_j != null ? ' (la plus ancienne depuis ' + plur(nuit.plus_ancienne_j, 'jour', 'jours') + ')' : ''));
    if (nuit.accords) m.push(plur(nuit.accords, 'accord du notaire en attente', 'accords du notaire en attente'));
    const ligne = (m.length ? m.join(', ') : 'rien en attente') + (ch.kivia ? ' — Kivia ' + ch.kivia : '');
    const pointsPage = s && Array.isArray(s.points) ? s.points.filter((x) => !/accords? du notaire en attente/.test(String(x))) : [];
    const points = [...pointsPage, ...(s && s.pieces_client ? [plur(s.pieces_client, 'pièce à obtenir', 'pièces à obtenir')] : []),
      ...(nuit.demandees ? [plur(nuit.demandees, 'pièce demandée sans réponse', 'pièces demandées sans réponse') + (nuit.relancees ? ', dont ' + nuit.relancees + ' déjà relancée' + (nuit.relancees > 1 ? 's' : '') : '')] : []),
      ...(nuit.accords ? [plur(nuit.accords, 'accord du notaire en attente', 'accords du notaire en attente')] : [])];
    const collabs = [ch.collaborateur, ch.collaborateur2].filter((c) => c && (c.nom || c.initiales));
    (collabs.length ? collabs : [null]).forEach((c, rang) => {
      const cle = c ? (c.id != null ? 'c' + c.id : sansAccent(c.initiales || c.nom)) : '—';
      if (!parCollab.has(cle)) parCollab.set(cle, { nom: c ? (c.nom || c.initiales) : 'Sans collaborateur désigné', courriel: c && c.courriel ? c.courriel : null, dossiers: [] });
      parCollab.get(cle).dossiers.push(Object.assign({ reference: ch.kivia || d.siren, denomination: d.denomination || '', ligne: ligne + (rang ? ' — en deuxième collaborateur' : ''),
        points, lien: base + '/?dossier=' + d.siren }, rang ? { role: 'deuxième collaborateur' } : {}));
    });
  }
  const collaborateurs = [...parCollab.values()].sort((x, y) => x.nom.localeCompare(y.nom, 'fr'));
  return res.status(200).json({
    outil: 'FUSION', genere_le: new Date().toISOString(),
    associe: { cle: associe, nom: pAssocie ? pAssocie.nom || associe : associe, courriel: pAssocie && pAssocie.courriel ? pAssocie.courriel : null },
    destinataires: [...new Set(collaborateurs.map((c) => c.courriel).filter(Boolean))],
    sans_courriel: collaborateurs.filter((c) => !c.courriel).map((c) => c.nom),
    dossiers: n, collaborateurs,
  });
}

// ---- entrée ----
export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  try {
    // synthèse du jeudi : lue par la tâche planifiée avec sa clé, AVANT la garde CARNET (comme MARTEAU et VITIS)
    if (req.method === 'GET' && String((req.query || {}).synthese || '') === '1') return await synthese(res, req.query);
    // lot 5 de CARNET (26/11/2026) : lecture comme écriture d'un dossier demandent une personne connectée ayant FUSION dans CARNET
    const qui = await verifierPersonne(req, 'fusion');
    if (!qui.ok) { if (qui.expire) res.setHeader('X-Acces', 'carnet'); return res.status(qui.code).json({ erreur: qui.message }); }
    if (req.method === 'GET') {
      if (req.query.liste) return await lister(res);
      const siren = sirenPropre(req.query.siren);
      if (!siren) return res.status(400).json({ erreur: 'siren requis (9 chiffres), ou liste=1' });
      return await charger(res, siren);
    }
    if (req.method !== 'POST') return res.status(405).json({ erreur: 'GET ou POST attendu' });
    const corps = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    switch (corps.action) {
      case 'initialiser': return await initialiser(res, corps);
      case 'parcelles':   return await parcelles(res, corps);
      case 'groupes':     return await groupes(res, corps);
      case 'renumeroter': return await renumeroter(res, corps);
      case 'drive':       return await drive(res, corps);
      case 'document':    return await document(res, corps);
      case 'journal':     return await journal(res, corps);
      default:            return res.status(400).json({ erreur: 'action inconnue', actions: ['initialiser', 'parcelles', 'groupes', 'renumeroter', 'drive', 'document', 'journal'] });
    }
  } catch (e) {
    const motif = String((e && e.message) || e);
    const permission = /permission denied/i.test(motif);
    return res.status(500).json({
      erreur: permission ? 'Base : permission refusée — le GRANT du schéma public n’a pas été exécuté (voir sql/fusion.sql)' : 'Base indisponible',
      motif,
    });
  }
}
