// controllers/UtilisateurController.js
import jwt from "jsonwebtoken";
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import Utilisateur from '../models/Utilisateur.js';
import Magasin from '../models/Magasin.js';
import Employe from '../models/Employe.js';
import PasswordReset from '../models/PasswordReset.js';
import { sendResetCode } from '../Services/emailService.js';
import Entrepot from '../models/Entrepot.js';
import { urlPhoto, supprimerPhoto } from '../middleware/uploadPhotoProfil.js';
import {
    signerJeton, minutesDeBlocage, noterEchec, effacerEchecs, versionSession, revoquerSessions, MAX_ESSAIS, BLOCAGE_MINUTES,
} from '../utils/securite.js';
import { demanderSuppression, dateEffacement } from '../Services/SuppressionCompte.js';
import { boutiqueSuspendue, CODE_SUSPENDU, MESSAGE_SUSPENDU } from '../utils/suspension.js';

const DEFAULT_COUNTRY = 'CI'; // Pays par défaut pour parser les numéros locaux

// ============================================================
// FONCTION UTILITAIRE : Générer le token JWT
// ============================================================
function generateToken(userId, telephone, role) {
    // Nouveau compte : version de session 1 (valeur par défaut de la colonne)
    return signerJeton({ id: userId, telephone, role, type: 'utilisateur', sv: 1 });
}

// ============================================================
// FONCTION UTILITAIRE : Valider et nettoyer un téléphone
// Retourne { valid: true, cleaned: '+2250707070707' }
// ou      { valid: false, error: 'message' }
// ============================================================
function cleanAndValidateTelephone(telephone, defaultCountry = DEFAULT_COUNTRY) {
    if (!telephone || typeof telephone !== 'string') {
        return { valid: false, error: 'Numéro de téléphone requis' };
    }

    // Nettoyer les caractères de mise en forme
    const sanitized = telephone.replace(/[\s\-().]/g, '');

    // Parser avec libphonenumber-js
    const phoneNumber = parsePhoneNumberFromString(sanitized, defaultCountry);

    if (!phoneNumber || !phoneNumber.isValid()) {
        return { valid: false, error: 'Numéro de téléphone invalide' };
    }

    return {
        valid: true,
        cleaned: phoneNumber.number, // Format E.164 : +2250707070707
        formatted: phoneNumber.formatInternational(),
        country: phoneNumber.country,
    };
}

class UtilisateurController {

    /**
     * INSCRIPTION d'un nouvel utilisateur
     * Le rôle est automatiquement défini comme 'client'
     * ⚠️ AUCUN rôle ne vient du frontend pour des raisons de sécurité
     * ✅ Crée automatiquement le magasin
     */
    static async register(req, res) {
        try {
            const { fullname, telephone, password, email } = req.body;

            // Validation des données
            if (!fullname || !telephone || !password) {
                return res.status(400).json({
                    success: false,
                    message: 'Nom, téléphone et mot de passe sont obligatoires'
                });
            }

            // Validation du mot de passe (4 chiffres)
            if (!/^\d{4}$/.test(password)) {
                return res.status(400).json({
                    success: false,
                    message: 'Le mot de passe doit contenir exactement 4 chiffres'
                });
            }

            // ✅ Validation + nettoyage du téléphone
            const telCheck = cleanAndValidateTelephone(telephone, DEFAULT_COUNTRY);
            if (!telCheck.valid) {
                return res.status(400).json({
                    success: false,
                    message: telCheck.error
                });
            }
            const cleanedTelephone = telCheck.cleaned;

            // Vérifier si l'utilisateur existe déjà
            const existingUser = await Utilisateur.findOnly(cleanedTelephone);
            if (existingUser) {
                return res.status(400).json({
                    success: false,
                    message: 'Un utilisateur avec ce numéro existe déjà'
                });
            }

            // Créer l'utilisateur - Le rôle 'client' est automatiquement attribué
            const userId = await Utilisateur.create({
                fullname,
                telephone: cleanedTelephone,
                password,
                email: email || null
            });

            // ✅ Créer automatiquement le magasin du patron
            try {
                await Magasin.create(userId, {
                    telephone: cleanedTelephone
                });
                console.log(`✅ Magasin créé automatiquement pour l'utilisateur ${userId}`);
            } catch (magasinError) {
                console.error('⚠️ Erreur création magasin (non bloquant):', magasinError);
            }

            // Récupérer l'utilisateur créé
            const newUser = await Utilisateur.findById(userId);

            // Générer le token
            const token = generateToken(
                newUser.id_utilisateur,
                newUser.telephone,
                newUser.role_nom
            );

            return res.status(201).json({
                success: true,
                message: 'Utilisateur créé avec succès',
                token,
                user: {
                    id: newUser.id_utilisateur,
                    slug: newUser.slug,
                    fullname: newUser.fullname,
                    telephone: newUser.telephone,
                    email: newUser.email,
                    role: newUser.role_nom,
                    actif: newUser.actif
                }
            });

        } catch (error) {
            console.error('❌ Register error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la création du compte',
                error: process.env.NODE_ENV === 'development' ? error.message : undefined
            });
        }
    }

    /**
     * CRÉER un utilisateur avec un rôle spécifique (UNIQUEMENT pour Admin)
     */
    static async createUserByAdmin(req, res) {
        try {
            // Vérifier si l'utilisateur est admin
            if (req.user.role !== 'admin') {
                return res.status(403).json({
                    success: false,
                    message: 'Accès non autorisé. Seul un administrateur peut créer des utilisateurs avec des rôles spécifiques.'
                });
            }

            const { fullname, telephone, password, email, roleName } = req.body;

            if (!fullname || !telephone || !password || !roleName) {
                return res.status(400).json({
                    success: false,
                    message: 'Nom, téléphone, mot de passe et rôle sont obligatoires'
                });
            }

            // Vérifier que le rôle existe
            const roles = await Utilisateur.getAllRoles();
            const roleExists = roles.some(r => r.nom === roleName);
            if (!roleExists) {
                return res.status(400).json({
                    success: false,
                    message: `Le rôle '${roleName}' n'existe pas`
                });
            }

            // ✅ Validation + nettoyage du téléphone
            const telCheck = cleanAndValidateTelephone(telephone, DEFAULT_COUNTRY);
            if (!telCheck.valid) {
                return res.status(400).json({
                    success: false,
                    message: telCheck.error
                });
            }
            const cleanedTelephone = telCheck.cleaned;

            // Vérifier si l'utilisateur existe déjà
            const existingUser = await Utilisateur.findOnly(cleanedTelephone);
            if (existingUser) {
                return res.status(400).json({
                    success: false,
                    message: 'Un utilisateur avec ce numéro existe déjà'
                });
            }

            // Créer l'utilisateur avec le rôle spécifié
            const userId = await Utilisateur.createWithRole({
                fullname,
                telephone: cleanedTelephone,
                password,
                email: email || null,
                roleName
            });

            const newUser = await Utilisateur.findById(userId);

            return res.status(201).json({
                success: true,
                message: 'Utilisateur créé avec succès',
                user: {
                    id: newUser.id_utilisateur,
                    slug: newUser.slug,
                    fullname: newUser.fullname,
                    telephone: newUser.telephone,
                    email: newUser.email,
                    role: newUser.role_nom,
                    actif: newUser.actif
                }
            });

        } catch (error) {
            console.error('❌ CreateUserByAdmin error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la création de l\'utilisateur'
            });
        }
    }

    /**
     * LOGIN
     */
    static async login(req, res) {
        try {
            const { telephone, password } = req.body;

            // ==================== 🔍 LOGS DÉBUT ====================
            console.log('');
            console.log('═══════════════════════════════════════════════════');
            console.log('🔐 [LOGIN] NOUVELLE TENTATIVE');
            console.log('⏰ Timestamp :', new Date().toISOString());
            console.log('📥 req.body :', {
                telephone: JSON.stringify(telephone),
                telephoneType: typeof telephone,
                telephoneLength: telephone?.length,
                passwordLength: password?.length,
                passwordType: typeof password,
            });
            // =========================================================

            if (!telephone || !password) {
                console.log('❌ [LOGIN] Étape 1 ÉCHEC → telephone ou password manquant');
                console.log('═══════════════════════════════════════════════════');
                return res.status(400).json({
                    success: false,
                    message: 'Téléphone et mot de passe sont obligatoires'
                });
            }

            // ✅ Validation + nettoyage du téléphone
            const telCheck = cleanAndValidateTelephone(telephone, DEFAULT_COUNTRY);
            if (!telCheck.valid) {
                console.log('❌ [LOGIN] Étape 2 ÉCHEC → téléphone invalide :', telephone);
                console.log('   → Raison :', telCheck.error);
                console.log('═══════════════════════════════════════════════════');
                return res.status(401).json({
                    success: false,
                    message: 'Identifiants invalides'
                });
            }
            const cleanedTelephone = telCheck.cleaned;
            console.log('🧹 [LOGIN] Étape 2 OK → telephone nettoyé :', JSON.stringify(cleanedTelephone));

            // ============================================================
            // 1️⃣ Recherche dans UTILISATEURS
            // ============================================================
            console.log('🔎 [LOGIN] Étape 3 → Recherche dans UTILISATEURS...');
            let user = await Utilisateur.findOnly(cleanedTelephone);
            let type = 'utilisateur';
            if (user) {
                console.log('   ✅ TROUVÉ dans utilisateurs');
                console.log('      id_utilisateur :', user.id_utilisateur);
                console.log('      fullname       :', user.fullname);
                console.log('      telephone      :', user.telephone);
                console.log('      actif          :', user.actif, '(type:', typeof user.actif, ')');
                console.log('      role_nom       :', user.role_nom);
            } else {
                console.log('   ❌ NON TROUVÉ dans utilisateurs');
            }

            // ============================================================
            // 2️⃣ Recherche dans EMPLOYÉS
            // ============================================================
            if (!user) {
                console.log('🔎 [LOGIN] Étape 4 → Recherche dans EMPLOYES...');
                user = await Employe.findByTelephone(cleanedTelephone);
                type = 'employe';
                if (user) {
                    console.log('   ✅ TROUVÉ dans employes');
                    console.log('      id_employe     :', user.id_employe);
                    console.log('      fullname       :', user.fullname);
                    console.log('      telephone      :', user.telephone);
                    console.log('      actif          :', user.actif, '(type:', typeof user.actif, ')');
                    console.log('      role_nom       :', user.role_nom);
                    console.log('      id_patron      :', user.id_patron);
                    console.log('      slug_patron    :', user.slug_patron);
                    console.log('      id_magasin     :', user.id_magasin);
                } else {
                    console.log('   ❌ NON TROUVÉ dans employes');
                }
            }

            // ============================================================
            // AUCUN RÉSULTAT
            // ============================================================
            if (!user) {
                console.log('');
                console.log('💥 [LOGIN] ÉCHEC FINAL → Aucun user/employé trouvé');
                console.log('   → telephone recherché :', JSON.stringify(cleanedTelephone));
                console.log('═══════════════════════════════════════════════════');
                return res.status(401).json({
                    success: false,
                    message: 'Identifiants invalides'
                });
            }

            // ============================================================
            // VÉRIFICATION STATUT ACTIF
            // ============================================================
            console.log('🔎 [LOGIN] Étape 5 → Vérification actif...');
            if (!user.actif) {
                console.log('❌ [LOGIN] ÉCHEC → Compte désactivé (actif =', user.actif, ')');
                console.log('═══════════════════════════════════════════════════');
                if (type === 'utilisateur' && user.suppression_demandee_le) {
                    const le = dateEffacement(user.suppression_demandee_le).toLocaleDateString('fr-FR');
                    return res.status(403).json({
                        success: false,
                        code: 'COMPTE_EN_SUPPRESSION',
                        message: `Ce compte est en cours de suppression : il sera effacé le ${le}. Pour l'annuler, appelez le 07 12 56 69 56.`
                    });
                }
                return res.status(403).json({
                    success: false,
                    message: 'Compte désactivé. Veuillez contacter l\'administrateur.'
                });
            }
            console.log('   ✅ Compte actif');

            // ============================================================
            // VÉRIFICATION MOT DE PASSE
            // ============================================================
            console.log('🔎 [LOGIN] Étape 6 → Vérification mot de passe (' + type + ')...');
            // Compte bloqué après trop de mauvais codes ?
            const idCompte = type === 'utilisateur' ? user.id_utilisateur : user.id_employe;
            const blocage = await minutesDeBlocage(type, idCompte);
            if (blocage > 0) {
                return res.status(429).json({
                    success: false,
                    code: 'COMPTE_BLOQUE',
                    message: `Trop de codes incorrects : compte bloqué encore ${blocage} minute${blocage > 1 ? 's' : ''}.`
                });
            }

            let isValidPassword = false;

            if (type === 'utilisateur') {
                console.log('   → Appel Utilisateur.verifyPassword(id_utilisateur =', user.id_utilisateur, ')');
                isValidPassword = await Utilisateur.verifyPassword(user.id_utilisateur, password);
            } else {
                console.log('   → Appel Employe.verifyPassword(id_employe =', user.id_employe, ')');
                isValidPassword = await Employe.verifyPassword(user.id_employe, password);
            }

            console.log('   → Résultat bcrypt.compare :', isValidPassword);

            if (!isValidPassword) {
                console.log('');
                console.log('💥 [LOGIN] ÉCHEC FINAL → Mot de passe incorrect');
                console.log('   → telephone :', cleanedTelephone);
                console.log('   → type      :', type);
                console.log('   → id        :', type === 'utilisateur' ? user.id_utilisateur : user.id_employe);
                console.log('═══════════════════════════════════════════════════');
                const echec = await noterEchec(type, idCompte);
                if (echec.bloque) {
                    return res.status(429).json({
                        success: false,
                        code: 'COMPTE_BLOQUE',
                        message: `${MAX_ESSAIS} codes incorrects : compte bloqué ${BLOCAGE_MINUTES} minutes.`
                    });
                }
                return res.status(401).json({
                    success: false,
                    message: echec.restants <= 2
                        ? `Identifiants invalides (encore ${echec.restants} essai${echec.restants > 1 ? 's' : ''} avant blocage)`
                        : 'Identifiants invalides'
                });
            }
            await effacerEchecs(type, idCompte);

            // Boutique désactivée par le Super Admin (abonnement non payé…) : pas de connexion
            const idBoutique = type === 'utilisateur' ? user.id_utilisateur : (user.id_patron || user.id_utilisateur);
            if (await boutiqueSuspendue(idBoutique)) {
                console.log('💥 [LOGIN] ÉCHEC → boutique désactivée (patron', idBoutique, ')');
                return res.status(403).json({ success: false, code: CODE_SUSPENDU, message: MESSAGE_SUSPENDU });
            }

            // ============================================================
            // GÉNÉRATION DU TOKEN
            // ============================================================
            console.log('🔎 [LOGIN] Étape 7 → Génération du token JWT...');
            const id = type === 'utilisateur' ? user.id_utilisateur : user.id_employe;
            const token = signerJeton({
                id, telephone: user.telephone, role: user.role_nom, type,
                sv: await versionSession(type, id),
            });
            console.log('   ✅ Token généré');

            // ============================================================
            // MAJ DERNIÈRE CONNEXION
            // ============================================================
            console.log('🔎 [LOGIN] Étape 8 → Maj dernière connexion...');
            if (type === 'utilisateur') {
                await Utilisateur.updateLastLogin(user.id_utilisateur);
            } else {
                await Employe.updateLastLogin(user.id_employe);
            }
            console.log('   ✅ Dernière connexion mise à jour');

            // ============================================================
            // RÉPONSE SUCCÈS
            // ============================================================
            console.log('');
            console.log('✅ [LOGIN] SUCCÈS TOTAL pour :', user.fullname, '(' + type + ')');
            console.log('   → id :', id);
            console.log('   → slug :', type === 'utilisateur' ? user.slug : user.slug_patron);
            console.log('   → role :', user.role_nom);
            console.log('   → id_magasin :', type === 'employe' ? user.id_magasin : null);
            console.log('═══════════════════════════════════════════════════');
            console.log('');

            // ═══════════════════════════════════════════════════════════
// ✅ NOUVEAU : charger les entrepôts + fonctionnalités
// ═══════════════════════════════════════════════════════════
// Un employé voit les entrepôts de son patron (l'accès à la page suit ses permissions)
let entrepots = [];
try {
    entrepots = await Entrepot.findAllByUser(type === 'utilisateur' ? user.id_utilisateur : (user.id_patron || user.id_utilisateur));
} catch (err) {
    console.error('⚠️ Impossible de charger les entrepôts:', err);
}

const fonctionnalites = {
    entrepot: entrepots.length > 0,
    multi_magasins: entrepots.some(e => e.role_membre === 'proprietaire'),
    transferts: entrepots.length > 0,
};

return res.status(200).json({
    success: true,
    message: 'Connexion réussie',
    token,
    user: {
        id,
        type,
        slug: type === 'utilisateur' ? user.slug : user.slug_patron,
        fullname: user.fullname,
        telephone: user.telephone,
        email: user.email || null,
        role: user.role_nom,
        id_magasin: type === 'employe' ? user.id_magasin : null,
        actif: user.actif,
        photo_url: user.photo_url || null,
        entrepots,        // ✅ NOUVEAU
        fonctionnalites,  // ✅ NOUVEAU
    }
});

        } catch (error) {
            console.log('');
            console.log(' [LOGIN] EXCEPTION NON PRÉVUE ');
            console.error('   Message :', error.message);
            console.error('   Stack :', error.stack);
            console.log('═══════════════════════════════════════════════════');
            console.log('');
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la connexion'
            });
        }
    }

    /** POST /api/utilisateur/renouveler : nouveau jeton de 12 h (appelé tant que l'on travaille) */
    static async renouveler(req, res) {
        try {
            const type = req.user.type === 'employe' ? 'employe' : 'utilisateur';
            const id = type === 'employe' ? req.user.id_employe : req.user.id;
            const token = signerJeton({ id, telephone: req.user.telephone, role: req.user.role, type, sv: await versionSession(type, id) });
            return res.json({ success: true, token });
        } catch (error) {
            console.error('❌ Renouveler session :', error);
            return res.status(500).json({ success: false, message: 'Erreur lors du renouvellement de la session' });
        }
    }

    /**
     * POST /api/utilisateur/verifier-code { password } : déverrouiller l'écran après inactivité.
     * Mêmes règles que la connexion : 5 mauvais codes → compte bloqué et toutes les sessions fermées.
     */
    static async verifierCode(req, res) {
        try {
            const type = req.user.type === 'employe' ? 'employe' : 'utilisateur';
            const id = type === 'employe' ? req.user.id_employe : req.user.id;
            const { password } = req.body || {};
            if (!password) return res.status(400).json({ success: false, message: 'Saisissez votre code' });

            const blocage = await minutesDeBlocage(type, id);
            if (blocage > 0) {
                return res.status(429).json({ success: false, code: 'COMPTE_BLOQUE', message: `Compte bloqué encore ${blocage} minute${blocage > 1 ? 's' : ''}.` });
            }
            const ok = type === 'utilisateur'
                ? await Utilisateur.verifyPassword(id, String(password))
                : await Employe.verifyPassword(id, String(password));
            if (!ok) {
                const echec = await noterEchec(type, id);
                if (echec.bloque) {
                    await revoquerSessions(type, id);
                    return res.status(429).json({ success: false, code: 'COMPTE_BLOQUE', message: `${MAX_ESSAIS} codes incorrects : compte bloqué ${BLOCAGE_MINUTES} minutes.` });
                }
                return res.status(400).json({ success: false, code: 'CODE_INCORRECT', restants: echec.restants, message: `Code incorrect (encore ${echec.restants} essai${echec.restants > 1 ? 's' : ''})` });
            }
            await effacerEchecs(type, id);
            const token = signerJeton({ id, telephone: req.user.telephone, role: req.user.role, type, sv: await versionSession(type, id) });
            return res.json({ success: true, token });
        } catch (error) {
            console.error('❌ Vérifier code :', error);
            return res.status(500).json({ success: false, message: 'Erreur lors de la vérification du code' });
        }
    }

    /**
     * POST /api/utilisateur/deconnecter-partout : ferme toutes les sessions ouvertes (autres appareils
     * compris) et renvoie un nouveau jeton pour rester connecté sur cet appareil.
     */
    static async deconnecterPartout(req, res) {
        try {
            const type = req.user.type === 'employe' ? 'employe' : 'utilisateur';
            const id = type === 'employe' ? req.user.id_employe : req.user.id;
            const sv = await revoquerSessions(type, id);
            const token = signerJeton({ id, telephone: req.user.telephone, role: req.user.role, type, sv });
            return res.json({ success: true, message: 'Tous les autres appareils ont été déconnectés', token });
        } catch (error) {
            console.error('❌ Déconnecter partout :', error);
            return res.status(500).json({ success: false, message: 'Erreur lors de la déconnexion des appareils' });
        }
    }

    /**
     * POST /api/utilisateur/supprimer-compte { password }
     * Réservé au patron. Bloque tout de suite le compte et les employés ; tout est effacé 30 jours plus tard.
     */
    static async supprimerCompte(req, res) {
        try {
            if (req.user.type === 'employe') {
                return res.status(403).json({
                    success: false,
                    message: 'Seul le patron peut supprimer le compte de la boutique. Demandez-lui de supprimer votre accès.'
                });
            }
            const { password } = req.body || {};
            if (!password || !(await Utilisateur.verifyPassword(req.user.id, password))) {
                return res.status(400).json({ success: false, message: 'Mot de passe incorrect.' });
            }
            const { date_effacement } = await demanderSuppression(req.user.id);
            console.log(` [Suppression] Demande du compte ${req.user.id}, effacement prévu le ${date_effacement.toISOString().slice(0, 10)}`);
            return res.json({
                success: true,
                date_effacement,
                message: `Votre compte est supprimé. Toutes les données de la boutique seront effacées le ${date_effacement.toLocaleDateString('fr-FR')}. Pour annuler d'ici là, appelez le 07 12 56 69 56.`
            });
        } catch (error) {
            console.error('Suppression du compte :', error);
            return res.status(500).json({ success: false, message: 'Erreur lors de la suppression du compte' });
        }
    }

    /** POST /api/utilisateur/logout : rien à faire côté serveur (le jeton est effacé sur l'appareil). */
    static async logout(req, res) {
        return res.json({ success: true, message: 'Déconnecté' });
    }

    /**
     * RÉCUPÉRER le profil de l'utilisateur connecté
     */
    static async getProfile(req, res) {
        try {
            // Un employé lit SA fiche (table employes), pas celle du patron
            if (req.user.type === 'employe') {
                const emp = await Employe.findById(req.user.id_employe);
                if (!emp) {
                    return res.status(404).json({ success: false, message: 'Employé non trouvé' });
                }
                // Entrepôts du patron : l'employé y accède si ses permissions le permettent
                let entrepotsPatron = [];
                try {
                    entrepotsPatron = await Entrepot.findAllByUser(req.user.id_utilisateur);
                } catch (err) {
                    console.error('⚠️ Impossible de charger les entrepôts:', err);
                }
                return res.status(200).json({ success: true, user: UtilisateurController.profilEmploye(emp, entrepotsPatron) });
            }

            const userId = req.user.id;
            const user = await Utilisateur.findById(userId);

            if (!user) {
                return res.status(404).json({
                    success: false,
                    message: 'Utilisateur non trouvé'
                });
            }

let entrepots = [];
try {
    entrepots = await Entrepot.findAllByUser(userId);
} catch (err) {
    console.error('⚠️ Impossible de charger les entrepôts:', err);
}

const fonctionnalites = {
    entrepot: entrepots.length > 0,
    multi_magasins: entrepots.some(e => e.role_membre === 'proprietaire'),
    transferts: entrepots.length > 0,
};

return res.status(200).json({
    success: true,
    user: {
        id: user.id_utilisateur,
        type: 'utilisateur',
        slug: user.slug,
        fullname: user.fullname,
        telephone: user.telephone,
        email: user.email,
        role: user.role_nom,
        id_magasin: null,
        actif: user.actif,
        photo_url: user.photo_url || null,
        date_creation: user.date_creation,
        derniere_connexion: user.derniere_connexion,
        entrepots,        // ✅ NOUVEAU
        fonctionnalites,  // ✅ NOUVEAU
    }
});

        } catch (error) {
            console.error('❌ GetProfile error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la récupération du profil'
            });
        }
    }

    /**
     * RÉCUPÉRER le profil par SLUG
     */
    static async getProfileBySlug(req, res) {
        try {
            const { slug } = req.params;
            const user = await Utilisateur.findBySlug(slug);

            if (!user) {
                return res.status(404).json({
                    success: false,
                    message: 'Utilisateur non trouvé'
                });
            }

            return res.status(200).json({
                success: true,
                user: {
                    id: user.id_utilisateur,
                    slug: user.slug,
                    fullname: user.fullname,
                    telephone: user.telephone,
                    email: user.email,
                    role: user.role_nom,
                    actif: user.actif,
                    date_creation: user.date_creation,
                    derniere_connexion: user.derniere_connexion
                }
            });

        } catch (error) {
            console.error('❌ GetProfileBySlug error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la récupération du profil'
            });
        }
    }

    /**
     * RÉCUPÉRER tous les utilisateurs (Admin)
     */
    static async getAllUsers(req, res) {
        try {
            if (req.user.role !== 'admin') {
                return res.status(403).json({
                    success: false,
                    message: 'Accès non autorisé'
                });
            }

            const users = await Utilisateur.findAll();

            return res.status(200).json({
                success: true,
                count: users.length,
                users: users.map(user => ({
                    id: user.id_utilisateur,
                    slug: user.slug,
                    fullname: user.fullname,
                    telephone: user.telephone,
                    email: user.email,
                    role: user.role_nom,
                    actif: user.actif,
                    date_creation: user.date_creation,
                    derniere_connexion: user.derniere_connexion
                }))
            });

        } catch (error) {
            console.error('❌ GetAllUsers error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la récupération des utilisateurs'
            });
        }
    }

    /**
     * RÉCUPÉRER les utilisateurs par rôle (Admin)
     */
    static async getUsersByRole(req, res) {
        try {
            const { role } = req.params;

            if (req.user.role !== 'admin') {
                return res.status(403).json({
                    success: false,
                    message: 'Accès non autorisé'
                });
            }

            const users = await Utilisateur.findByRole(role);

            return res.status(200).json({
                success: true,
                count: users.length,
                users
            });

        } catch (error) {
            console.error('❌ GetUsersByRole error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la récupération des utilisateurs'
            });
        }
    }

    /**
     * METTRE À JOUR le profil de l'utilisateur connecté
     * ⚠️ NE PEUT PAS changer son propre rôle
     */
    /**
     * Fiche « profil » d'un employé, au même format que la réponse de connexion
     * (le slug reste celui du patron : il sert aux adresses des pages).
     */
    /**
     * MA PHOTO DE PROFIL (patron ou employé, chacun la sienne)
     * POST /api/utilisateur/photo  (champ « photo »)   DELETE /api/utilisateur/photo
     */
    static async definirPhoto(req, res) {
        const url = req.file ? urlPhoto(req.file.filename) : null;
        try {
            if (req.method === 'POST' && !req.file) {
                return res.status(400).json({ success: false, message: 'Aucune photo reçue' });
            }
            const r = req.user.type === 'employe'
                ? await Employe.definirPhoto(req.user.id_employe, req.user.id_utilisateur, url)
                : await Utilisateur.definirPhoto(req.user.id, url);
            if (!r.trouve) {
                if (url) supprimerPhoto(url);
                return res.status(404).json({ success: false, message: 'Compte introuvable' });
            }
            if (r.ancienne && r.ancienne !== url) supprimerPhoto(r.ancienne);
            return res.json({ success: true, photo_url: url, message: url ? 'Photo enregistrée' : 'Photo retirée' });
        } catch (error) {
            if (url) supprimerPhoto(url);
            console.error('❌ PhotoProfil error:', error);
            return res.status(500).json({ success: false, message: "Impossible d'enregistrer la photo" });
        }
    }

    static profilEmploye(emp, entrepots = []) {
        return {
            id: emp.id_employe,
            type: 'employe',
            slug: emp.slug_patron,
            fullname: emp.fullname,
            telephone: emp.telephone,
            email: null,
            role: emp.role_nom,
            id_magasin: emp.id_magasin,
            actif: emp.actif,
            photo_url: emp.photo_url || null,
            date_creation: emp.date_creation,
            derniere_connexion: emp.derniere_connexion,
            entrepots,
            fonctionnalites: { entrepot: entrepots.length > 0, multi_magasins: false, transferts: entrepots.length > 0 },
        };
    }

    /**
     * Un employé modifie SA fiche : nom et téléphone uniquement
     * (pas d'email pour les employés ; rôle, magasin et code restent gérés par le patron).
     */
    static async updateProfileEmploye(req, res) {
        const idEmploye = req.user.id_employe;
        const idPatron = req.user.id_utilisateur;
        const { fullname, telephone } = req.body;

        const nom = typeof fullname === 'string' ? fullname.trim() : undefined;
        if (fullname !== undefined && !nom) {
            return res.status(400).json({ success: false, message: 'Le nom ne peut pas être vide' });
        }

        let cleanedTelephone;
        if (telephone !== undefined && telephone !== null && telephone !== '') {
            const telCheck = cleanAndValidateTelephone(telephone, DEFAULT_COUNTRY);
            if (!telCheck.valid) {
                return res.status(400).json({ success: false, message: telCheck.error });
            }
            cleanedTelephone = telCheck.cleaned;

            const actuel = await Employe.findById(idEmploye);
            if (actuel && actuel.telephone !== cleanedTelephone) {
                // Le numéro sert à se connecter : il ne doit appartenir à personne d'autre
                const patron = await Utilisateur.findOnly(cleanedTelephone);
                const autreEmploye = await Employe.findByTelephone(cleanedTelephone);
                if (patron || (autreEmploye && autreEmploye.id_employe !== idEmploye)) {
                    return res.status(409).json({
                        success: false,
                        message: 'Ce numéro est déjà utilisé par un autre compte'
                    });
                }
            } else {
                cleanedTelephone = undefined; // inchangé
            }
        }

        if (nom === undefined && cleanedTelephone === undefined) {
            const emp = await Employe.findById(idEmploye);
            const entrepotsPatron = await Entrepot.findAllByUser(idPatron).catch(() => []);
            return res.status(200).json({ success: true, message: 'Aucune modification', user: UtilisateurController.profilEmploye(emp, entrepotsPatron) });
        }

        await Employe.update(idEmploye, idPatron, { fullname: nom, telephone: cleanedTelephone });
        const emp = await Employe.findById(idEmploye);
        if (!emp) {
            return res.status(404).json({ success: false, message: 'Employé non trouvé' });
        }
        return res.status(200).json({
            success: true,
            message: 'Profil mis à jour avec succès',
            user: UtilisateurController.profilEmploye(emp, await Entrepot.findAllByUser(idPatron).catch(() => []))
        });
    }

    static async updateProfile(req, res) {
        try {
            // Un employé ne doit jamais modifier le compte du patron
            if (req.user.type === 'employe') {
                return await UtilisateurController.updateProfileEmploye(req, res);
            }

            const userId = req.user.id;
            const { fullname, telephone, email } = req.body;

            let cleanedTelephone;
            if (telephone !== undefined && telephone !== null && telephone !== '') {
                const telCheck = cleanAndValidateTelephone(telephone, DEFAULT_COUNTRY);
                if (!telCheck.valid) {
                    return res.status(400).json({
                        success: false,
                        message: telCheck.error
                    });
                }
                cleanedTelephone = telCheck.cleaned;
            }

            const updatedUser = await Utilisateur.update(userId, {
                fullname,
                telephone: cleanedTelephone,
                email
            });

            if (!updatedUser) {
                return res.status(404).json({
                    success: false,
                    message: 'Utilisateur non trouvé'
                });
            }

            return res.status(200).json({
                success: true,
                message: 'Profil mis à jour avec succès',
                user: {
                    id: updatedUser.id_utilisateur,
                    type: 'utilisateur',
                    slug: updatedUser.slug,
                    fullname: updatedUser.fullname,
                    telephone: updatedUser.telephone,
                    email: updatedUser.email,
                    role: updatedUser.role_nom,
                    id_magasin: null,
                    actif: updatedUser.actif,
                    photo_url: updatedUser.photo_url || null
                }
            });

        } catch (error) {
            console.error('❌ UpdateProfile error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la mise à jour du profil'
            });
        }
    }

    /**
     * METTRE À JOUR le rôle d'un utilisateur (UNIQUEMENT Admin)
     */
    static async updateUserRole(req, res) {
        try {
            const { id } = req.params;
            const { roleName } = req.body;

            if (req.user.role !== 'admin') {
                return res.status(403).json({
                    success: false,
                    message: 'Accès non autorisé. Seul un administrateur peut changer les rôles.'
                });
            }

            if (!roleName) {
                return res.status(400).json({
                    success: false,
                    message: 'Le nom du rôle est obligatoire'
                });
            }

            const roles = await Utilisateur.getAllRoles();
            const roleExists = roles.some(r => r.nom === roleName);
            if (!roleExists) {
                return res.status(400).json({
                    success: false,
                    message: `Le rôle '${roleName}' n'existe pas`
                });
            }

            if (parseInt(id) === req.user.id) {
                return res.status(400).json({
                    success: false,
                    message: 'Vous ne pouvez pas modifier votre propre rôle'
                });
            }

            const updatedUser = await Utilisateur.updateRole(id, roleName);

            if (!updatedUser) {
                return res.status(404).json({
                    success: false,
                    message: 'Utilisateur non trouvé'
                });
            }

            return res.status(200).json({
                success: true,
                message: 'Rôle mis à jour avec succès',
                user: {
                    id: updatedUser.id_utilisateur,
                    fullname: updatedUser.fullname,
                    role: updatedUser.role_nom
                }
            });

        } catch (error) {
            console.error('❌ UpdateUserRole error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors du changement de rôle'
            });
        }
    }

    /**
     * METTRE À JOUR un utilisateur (Admin)
     */
    static async updateUserById(req, res) {
        try {
            const { id } = req.params;

            if (req.user.role !== 'admin') {
                return res.status(403).json({
                    success: false,
                    message: 'Accès non autorisé'
                });
            }

            const { fullname, telephone, email, actif } = req.body;

            if (parseInt(id) === req.user.id && actif === false) {
                return res.status(400).json({
                    success: false,
                    message: 'Vous ne pouvez pas désactiver votre propre compte'
                });
            }

            let cleanedTelephone;
            if (telephone !== undefined && telephone !== null && telephone !== '') {
                const telCheck = cleanAndValidateTelephone(telephone, DEFAULT_COUNTRY);
                if (!telCheck.valid) {
                    return res.status(400).json({
                        success: false,
                        message: telCheck.error
                    });
                }
                cleanedTelephone = telCheck.cleaned;
            }

            const updatedUser = await Utilisateur.update(id, {
                fullname,
                telephone: cleanedTelephone,
                email,
                actif
            });

            if (!updatedUser) {
                return res.status(404).json({
                    success: false,
                    message: 'Utilisateur non trouvé'
                });
            }

            return res.status(200).json({
                success: true,
                message: 'Utilisateur mis à jour avec succès',
                user: {
                    id: updatedUser.id_utilisateur,
                    slug: updatedUser.slug,
                    fullname: updatedUser.fullname,
                    telephone: updatedUser.telephone,
                    email: updatedUser.email,
                    role: updatedUser.role_nom,
                    actif: updatedUser.actif
                }
            });

        } catch (error) {
            console.error('❌ UpdateUserById error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la mise à jour de l\'utilisateur'
            });
        }
    }

    /**
     * METTRE À JOUR le mot de passe
     */
    static async updatePassword(req, res) {
        try {
            const userId = req.user.id;
            const { currentPassword, newPassword } = req.body;

            if (!currentPassword || !newPassword) {
                return res.status(400).json({
                    success: false,
                    message: 'Mot de passe actuel et nouveau mot de passe sont obligatoires'
                });
            }

            const isValid = await Utilisateur.verifyPassword(userId, currentPassword);
            if (!isValid) {
                return res.status(401).json({
                    success: false,
                    message: 'Mot de passe actuel incorrect'
                });
            }

            if (newPassword.length < 4) {
                return res.status(400).json({
                    success: false,
                    message: 'Le nouveau mot de passe doit contenir au moins 4 caractères'
                });
            }

            const updated = await Utilisateur.updatePassword(userId, newPassword);

            if (!updated) {
                return res.status(500).json({
                    success: false,
                    message: 'Erreur lors de la mise à jour du mot de passe'
                });
            }

            return res.status(200).json({
                success: true,
                message: 'Mot de passe mis à jour avec succès'
            });

        } catch (error) {
            console.error('❌ UpdatePassword error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la mise à jour du mot de passe'
            });
        }
    }

    /**
     * ÉTAPE 1 : Demander un code de réinitialisation par email
     */
    static async forgotPassword(req, res) {
        try {
            const { email } = req.body;

            if (!email) {
                return res.status(400).json({
                    success: false,
                    message: 'L\'adresse email est obligatoire'
                });
            }

            const cleanedEmail = email.trim().toLowerCase();

            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanedEmail)) {
                return res.status(400).json({
                    success: false,
                    message: 'Adresse email invalide'
                });
            }

            const ip = req.ip || req.connection.remoteAddress;

            const genericResponse = {
                success: true,
                message: 'Si cette adresse email est enregistrée, un code de réinitialisation a été envoyé.'
            };

            const user = await Utilisateur.findByEmail(cleanedEmail);

            if (!user) {
                console.log('⚠️ [FORGOT-PWD] Email inconnu:', cleanedEmail);
                return res.status(200).json(genericResponse);
            }

            if (!user.actif) {
                return res.status(403).json({
                    success: false,
                    message: 'Compte désactivé. Contactez l\'administrateur.'
                });
            }

            const recentCount = await PasswordReset.countRecentRequests(cleanedEmail, 15);
            if (recentCount >= 3) {
                return res.status(429).json({
                    success: false,
                    message: 'Trop de demandes. Veuillez réessayer dans 15 minutes.'
                });
            }

            const { code } = await PasswordReset.createOTP(
                cleanedEmail,
                user.id_utilisateur,
                ip
            );

            const emailResult = await sendResetCode(cleanedEmail, code, user.fullname);

            if (!emailResult.success) {
                console.error('❌ [FORGOT-PWD] Échec envoi email');
                return res.status(500).json({
                    success: false,
                    message: 'Impossible d\'envoyer l\'email. Réessayez plus tard.'
                });
            }

            console.log(`✅ [FORGOT-PWD] Code envoyé à ${cleanedEmail}`);

            return res.status(200).json(genericResponse);

        } catch (error) {
            console.error('❌ ForgotPassword error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la demande de réinitialisation'
            });
        }
    }

    /**
     * ÉTAPE 2 : Vérifier le code OTP
     */
    static async verifyResetCode(req, res) {
        try {
            const { email, code } = req.body;

            if (!email || !code) {
                return res.status(400).json({
                    success: false,
                    message: 'Email et code sont obligatoires'
                });
            }

            const cleanedEmail = email.trim().toLowerCase();
            const result = await PasswordReset.verifyOTP(cleanedEmail, code);

            if (!result.valid) {
                return res.status(400).json({
                    success: false,
                    message: result.reason
                });
            }

            return res.status(200).json({
                success: true,
                message: 'Code valide'
            });

        } catch (error) {
            console.error('❌ VerifyResetCode error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la vérification du code'
            });
        }
    }

    /**
     * ÉTAPE 3 : Réinitialiser le mot de passe
     */
    static async resetPassword(req, res) {
        try {
            const { email, code, newPassword } = req.body;

            if (!email || !code || !newPassword) {
                return res.status(400).json({
                    success: false,
                    message: 'Email, code et nouveau mot de passe sont obligatoires'
                });
            }

            if (!/^\d{4}$/.test(newPassword)) {
                return res.status(400).json({
                    success: false,
                    message: 'Le nouveau mot de passe doit contenir exactement 4 chiffres'
                });
            }

            const cleanedEmail = email.trim().toLowerCase();

            const verification = await PasswordReset.verifyOTP(cleanedEmail, code);
            if (!verification.valid) {
                return res.status(400).json({
                    success: false,
                    message: verification.reason
                });
            }

            const otp = verification.otp;

            const updated = await Utilisateur.updatePassword(otp.id_utilisateur, newPassword);

            if (!updated) {
                return res.status(500).json({
                    success: false,
                    message: 'Erreur lors de la mise à jour du mot de passe'
                });
            }

            await PasswordReset.markAsUsed(otp.id_otp);

            console.log(`✅ [RESET-PWD] Mot de passe réinitialisé pour ${cleanedEmail}`);

            return res.status(200).json({
                success: true,
                message: 'Mot de passe réinitialisé avec succès. Vous pouvez vous connecter.'
            });

        } catch (error) {
            console.error('❌ ResetPassword error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la réinitialisation'
            });
        }
    }

    /**
     * ACTIVER/DÉSACTIVER un utilisateur (Admin)
     */
    static async toggleUserActivation(req, res) {
        try {
            const { id } = req.params;
            const { actif } = req.body;

            if (req.user.role !== 'admin') {
                return res.status(403).json({
                    success: false,
                    message: 'Accès non autorisé'
                });
            }

            if (actif === undefined || actif === null) {
                return res.status(400).json({
                    success: false,
                    message: 'Le statut actif est obligatoire'
                });
            }

            if (parseInt(id) === req.user.id && !actif) {
                return res.status(400).json({
                    success: false,
                    message: 'Vous ne pouvez pas désactiver votre propre compte'
                });
            }

            const updated = await Utilisateur.toggleActivation(id, actif);

            if (!updated) {
                return res.status(404).json({
                    success: false,
                    message: 'Utilisateur non trouvé'
                });
            }

            return res.status(200).json({
                success: true,
                message: `Utilisateur ${actif ? 'activé' : 'désactivé'} avec succès`
            });

        } catch (error) {
            console.error('❌ ToggleUserActivation error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la modification du statut'
            });
        }
    }

    /**
     * SUPPRIMER un utilisateur (Admin)
     */
    static async deleteUser(req, res) {
        try {
            const { id } = req.params;

            if (req.user.role !== 'admin') {
                return res.status(403).json({
                    success: false,
                    message: 'Accès non autorisé'
                });
            }

            if (parseInt(id) === req.user.id) {
                return res.status(400).json({
                    success: false,
                    message: 'Vous ne pouvez pas supprimer votre propre compte'
                });
            }

            const deleted = await Utilisateur.delete(id);

            if (!deleted) {
                return res.status(404).json({
                    success: false,
                    message: 'Utilisateur non trouvé'
                });
            }

            return res.status(200).json({
                success: true,
                message: 'Utilisateur supprimé avec succès'
            });

        } catch (error) {
            console.error('❌ DeleteUser error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la suppression de l\'utilisateur'
            });
        }
    }

    /**
     * RECHERCHER des utilisateurs (Admin)
     */
    static async searchUsers(req, res) {
        try {
            const { keyword } = req.query;

            if (req.user.role !== 'admin') {
                return res.status(403).json({
                    success: false,
                    message: 'Accès non autorisé'
                });
            }

            if (!keyword || keyword.length < 2) {
                return res.status(400).json({
                    success: false,
                    message: 'Le terme de recherche doit contenir au moins 2 caractères'
                });
            }

            const users = await Utilisateur.search(keyword);

            return res.status(200).json({
                success: true,
                count: users.length,
                users
            });

        } catch (error) {
            console.error('❌ SearchUsers error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la recherche'
            });
        }
    }

    /**
     * STATISTIQUES des utilisateurs (Admin)
     */
    static async getUserStats(req, res) {
        try {
            if (req.user.role !== 'admin') {
                return res.status(403).json({
                    success: false,
                    message: 'Accès non autorisé'
                });
            }

            const total = await Utilisateur.count();

            const roles = await Utilisateur.getAllRoles();
            const byRole = {};

            for (const role of roles) {
                byRole[role.nom] = await Utilisateur.countByRole(role.nom);
            }

            return res.status(200).json({
                success: true,
                stats: {
                    total,
                    byRole
                }
            });

        } catch (error) {
            console.error('❌ GetUserStats error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la récupération des statistiques'
            });
        }
    }

    /**
     * RÉCUPÉRER tous les rôles disponibles (Admin)
     */
    static async getAllRoles(req, res) {
        try {
            if (req.user.role !== 'admin') {
                return res.status(403).json({
                    success: false,
                    message: 'Accès non autorisé'
                });
            }

            const roles = await Utilisateur.getAllRoles();

            return res.status(200).json({
                success: true,
                roles
            });

        } catch (error) {
            console.error('❌ GetAllRoles error:', error);
            return res.status(500).json({
                success: false,
                message: 'Erreur lors de la récupération des rôles'
            });
        }
    }
}

export default UtilisateurController;