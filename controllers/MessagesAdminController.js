// controllers/MessagesAdminController.js
// Console Super Admin : messages envoyés sur les téléphones de tous ceux qui ont l'application.
//   - annonces (tout de suite ou programmées)
//   - calendrier des fêtes
//   - réglages du bonjour du matin et du rappel de caisse
import { pool } from '../config/db.js';
import Plateforme from '../models/Plateforme.js';
import { compter, envoyerAnnonce, remplir, messageDuMatin } from '../Services/notificationsAuto.js';

const CIBLES = ['tous', 'patrons', 'employes'];
const PAYS = ['tous', 'CI', 'BF'];
const texte = (v, max) => String(v ?? '').trim().slice(0, max);
const choix = (v, liste, def) => (liste.includes(v) ? v : def);
const DATE_HEURE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/;

const erreur = (res, e, ou) => {
    if (e.statusCode) return res.status(e.statusCode).json({ success: false, message: e.message });
    console.error(`MessagesAdminController.${ou}:`, e);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
};
const refus = (message) => Object.assign(new Error(message), { statusCode: 400 });

/** Exemple de ce que lira une personne (Awa, Boutique Awa) */
const EXEMPLE = { prenom: 'Awa', boutique: 'Boutique Awa', jour: 'lundi' };

function lireFete(b) {
    const nom = texte(b.nom, 80);
    const titre = texte(b.titre, 80);
    const message = texte(b.texte, 400);
    const jour = parseInt(b.jour, 10);
    const mois = parseInt(b.mois, 10);
    const annee = b.annee === '' || b.annee == null ? null : parseInt(b.annee, 10);
    const heure = parseInt(b.heure, 10);
    if (!nom) throw refus('Donnez un nom à la fête');
    if (!titre || !message) throw refus('Écrivez le titre et le message envoyés ce jour-là');
    if (!(mois >= 1 && mois <= 12) || !(jour >= 1 && jour <= 31)) throw refus('Choisissez le jour et le mois de la fête');
    const verif = new Date(Date.UTC(annee || 2028, mois - 1, jour)); // 2028 : année bissextile (29 février)
    if (verif.getUTCDate() !== jour) throw refus("Cette date n'existe pas");
    if (annee !== null && !(annee >= 2024 && annee <= 2100)) throw refus("L'année n'est pas valable");
    return {
        nom, titre, texte: message, jour, mois, annee,
        pays: choix(b.pays, PAYS, 'tous'),
        heure: heure >= 5 && heure <= 19 ? heure : 8,
        actif: b.actif === undefined ? 1 : (b.actif === true || b.actif === 1 || b.actif === '1') ? 1 : 0,
        a_confirmer: b.a_confirmer === true || b.a_confirmer === 1 || b.a_confirmer === '1' ? 1 : 0,
    };
}

class MessagesAdminController {
    /* ---------------- Annonces ---------------- */

    /** GET /annonces : les 100 dernières */
    static async annonces(req, res) {
        try {
            const [rows] = await pool.query(
                `SELECT * FROM annonces_push ORDER BY COALESCE(envoyee_le, date_prevue, date_creation) DESC, id_annonce DESC LIMIT 100`
            );
            return res.json({ success: true, annonces: rows });
        } catch (e) { return erreur(res, e, 'annonces'); }
    }

    /** GET /destinataires?cible=&pays= : combien de personnes et de téléphones */
    static async destinataires(req, res) {
        try {
            const r = await compter({ cible: choix(req.query.cible, CIBLES, 'tous'), pays: choix(req.query.pays, PAYS, 'tous') });
            return res.json({ success: true, ...r });
        } catch (e) { return erreur(res, e, 'destinataires'); }
    }

    /** POST /annonces { titre, texte, cible, pays, date_prevue? } */
    static async creerAnnonce(req, res) {
        try {
            const b = req.body || {};
            const titre = texte(b.titre, 80);
            const message = texte(b.texte, 400);
            if (!titre) throw refus('Écrivez un titre');
            if (!message) throw refus('Écrivez le message');
            let datePrevue = null;
            if (b.date_prevue) {
                const d = String(b.date_prevue).replace('T', ' ');
                if (!DATE_HEURE.test(d)) throw refus("La date d'envoi n'est pas valable");
                const [[{ futur }]] = await pool.query('SELECT ? > NOW() + INTERVAL 1 MINUTE AS futur', [`${d}:00`]);
                if (!Number(futur)) throw refus("La date d'envoi est déjà passée : choisissez une heure plus tard, ou envoyez tout de suite");
                datePrevue = `${d}:00`;
            }
            const [r] = await pool.query(
                `INSERT INTO annonces_push (titre, texte, cible, pays, date_prevue, cree_par) VALUES (?, ?, ?, ?, ?, ?)`,
                [titre, message, choix(b.cible, CIBLES, 'tous'), choix(b.pays, PAYS, 'tous'), datePrevue, req.superAdmin?.fullname || null]
            );
            const id = r.insertId;
            if (datePrevue) {
                return res.status(201).json({ success: true, message: 'Annonce programmée', id_annonce: id, programmee: true });
            }
            const envoi = await envoyerAnnonce(id);
            return res.status(201).json({
                success: true,
                message: envoi?.telephones ? `Annonce envoyée sur ${envoi.telephones} téléphone${envoi.telephones > 1 ? 's' : ''}` : "Annonce enregistrée, mais aucun téléphone n'a pu la recevoir",
                id_annonce: id,
                ...envoi,
            });
        } catch (e) { return erreur(res, e, 'creerAnnonce'); }
    }

    /** DELETE /annonces/:id : annule une annonce programmée (pas encore partie) */
    static async annulerAnnonce(req, res) {
        try {
            const [r] = await pool.query(
                "UPDATE annonces_push SET statut = 'annulee' WHERE id_annonce = ? AND statut = 'programmee'",
                [Number(req.params.id) || 0]
            );
            if (!r.affectedRows) throw Object.assign(new Error('Cette annonce est déjà partie ou annulée'), { statusCode: 409 });
            return res.json({ success: true, message: 'Annonce annulée' });
        } catch (e) { return erreur(res, e, 'annulerAnnonce'); }
    }

    /* ---------------- Fêtes ---------------- */

    /** GET /fetes : tout le calendrier, dans l'ordre de l'année */
    static async fetes(req, res) {
        try {
            const [rows] = await pool.query('SELECT * FROM fetes_push ORDER BY COALESCE(annee, 0), mois, jour, heure, id_fete');
            return res.json({ success: true, fetes: rows });
        } catch (e) { return erreur(res, e, 'fetes'); }
    }

    static async creerFete(req, res) {
        try {
            const f = lireFete(req.body || {});
            const [r] = await pool.query('INSERT INTO fetes_push SET ?', [f]);
            return res.status(201).json({ success: true, message: 'Fête ajoutée', id_fete: r.insertId });
        } catch (e) { return erreur(res, e, 'creerFete'); }
    }

    static async modifierFete(req, res) {
        try {
            const f = lireFete(req.body || {});
            const [r] = await pool.query('UPDATE fetes_push SET ? WHERE id_fete = ?', [f, Number(req.params.id) || 0]);
            if (!r.affectedRows) throw Object.assign(new Error('Fête introuvable'), { statusCode: 404 });
            return res.json({ success: true, message: 'Fête enregistrée' });
        } catch (e) { return erreur(res, e, 'modifierFete'); }
    }

    static async supprimerFete(req, res) {
        try {
            await pool.query('DELETE FROM fetes_push WHERE id_fete = ?', [Number(req.params.id) || 0]);
            return res.json({ success: true, message: 'Fête supprimée' });
        } catch (e) { return erreur(res, e, 'supprimerFete'); }
    }

    /* ---------------- Réglages automatiques ---------------- */

    /** GET /reglages : bonjour du matin, fêtes, rappel de caisse (+ le message de demain en exemple) */
    static async reglages(req, res) {
        try {
            const n = (await Plateforme.reglages()).notifications;
            const demain = new Date(Date.now() + 86400000);
            return res.json({
                success: true,
                reglages: n,
                exemple_demain: remplir(messageDuMatin(n.matin, demain), EXEMPLE),
            });
        } catch (e) { return erreur(res, e, 'reglages'); }
    }

    /** PUT /reglages { matin: { actif, heure, messages[] }, fetes: { actif }, caisse: { actif, heure } } */
    static async modifierReglages(req, res) {
        try {
            const r = await Plateforme.modifier({ notifications: req.body || {} });
            return res.json({ success: true, message: 'Réglages enregistrés', reglages: r.notifications });
        } catch (e) { return erreur(res, e, 'modifierReglages'); }
    }
}

export default MessagesAdminController;
