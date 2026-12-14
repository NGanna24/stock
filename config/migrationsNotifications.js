// config/migrationsNotifications.js
//
// Tables des messages envoyés à tous les téléphones (nouvelles tables, aucune table existante n'est touchée) :
// 1. annonces_push : messages écrits depuis la console et envoyés à tous (tout de suite ou programmés)
// 2. fetes_push : calendrier des fêtes (Noël, Nouvel An, Tabaski…) avec le message envoyé ce jour-là
// 3. preferences_notifications : ce que chaque personne veut recevoir (bonjour du matin, fêtes, rappel de caisse)
//
// Le calendrier est rempli une seule fois (quand la table est vide) ; ensuite il se gère depuis la console.

const TABLE_ANNONCES = `
CREATE TABLE IF NOT EXISTS annonces_push (
    id_annonce INT AUTO_INCREMENT PRIMARY KEY,
    titre VARCHAR(80) NOT NULL,
    texte VARCHAR(400) NOT NULL,
    cible ENUM('tous', 'patrons', 'employes') NOT NULL DEFAULT 'tous',
    pays ENUM('tous', 'CI', 'BF') NOT NULL DEFAULT 'tous',
    statut ENUM('programmee', 'envoyee', 'annulee') NOT NULL DEFAULT 'programmee',
    date_prevue DATETIME NULL,
    envoyee_le DATETIME NULL,
    nb_comptes INT NOT NULL DEFAULT 0,
    nb_telephones INT NOT NULL DEFAULT 0,
    cree_par VARCHAR(100) NULL,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_annonce_statut (statut, date_prevue)
)`;

const TABLE_FETES = `
CREATE TABLE IF NOT EXISTS fetes_push (
    id_fete INT AUTO_INCREMENT PRIMARY KEY,
    nom VARCHAR(80) NOT NULL,
    jour TINYINT NOT NULL,
    mois TINYINT NOT NULL,
    annee SMALLINT NULL,              -- vide : chaque année (Noël) ; rempli : cette année seulement (Tabaski)
    pays ENUM('tous', 'CI', 'BF') NOT NULL DEFAULT 'tous',
    heure TINYINT NOT NULL DEFAULT 8,
    titre VARCHAR(80) NOT NULL,
    texte VARCHAR(400) NOT NULL,
    actif TINYINT(1) NOT NULL DEFAULT 1,
    a_confirmer TINYINT(1) NOT NULL DEFAULT 0,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    date_maj DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_fete_date (mois, jour)
)`;

const TABLE_PREFERENCES = `
CREATE TABLE IF NOT EXISTS preferences_notifications (
    id_utilisateur INT NOT NULL,
    type_compte ENUM('utilisateur', 'employe') NOT NULL DEFAULT 'utilisateur',
    id_employe INT NOT NULL DEFAULT 0,
    matin TINYINT(1) NOT NULL DEFAULT 1,
    fetes TINYINT(1) NOT NULL DEFAULT 1,
    caisse TINYINT(1) NOT NULL DEFAULT 1,
    date_maj DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id_utilisateur, type_compte, id_employe),
    CONSTRAINT fk_pref_notif_utilisateur FOREIGN KEY (id_utilisateur)
        REFERENCES utilisateurs(id_utilisateur) ON DELETE CASCADE
)`;

// [nom, jour, mois, année (null = chaque année), pays, heure, titre, texte, à confirmer]
// {prenom} et {boutique} sont remplacés par le prénom de la personne et le nom de sa boutique.
const FETES = [
    ["Jour de l'An", 1, 1, null, 'tous', 8, 'Bonne année {prenom} !',
        "Toute l'équipe Miyo vous souhaite une excellente année : la santé, la paix et de très bonnes ventes chez {boutique}.", 0],
    ['Journée internationale des femmes', 8, 3, null, 'tous', 8, 'Bonne fête aux femmes !',
        "Miyo souhaite une belle journée à toutes les commerçantes et à toutes les femmes qui font vivre nos boutiques.", 0],
    ['Fête du Travail', 1, 5, null, 'tous', 8, 'Bonne fête du Travail {prenom} !',
        "Merci pour tout le travail fait chaque jour chez {boutique}. Bonne fête du 1er mai !", 0],
    ["Fête de l'Indépendance (Burkina Faso)", 5, 8, null, 'BF', 8, "Bonne fête de l'Indépendance !",
        "Joyeuse fête de l'Indépendance à tout le Burkina Faso ! Miyo vous souhaite une belle journée.", 0],
    ['Fête nationale (Côte d\'Ivoire)', 7, 8, null, 'CI', 8, 'Bonne fête nationale !',
        "Joyeuse fête de l'Indépendance à toute la Côte d'Ivoire ! Miyo vous souhaite une belle journée.", 0],
    ['Assomption', 15, 8, null, 'tous', 8, 'Bonne fête de l\'Assomption',
        "Miyo vous souhaite une belle fête de l'Assomption, à vous et à vos proches.", 0],
    ['Toussaint', 1, 11, null, 'tous', 8, 'Bonne Toussaint',
        "Miyo vous souhaite une belle et paisible journée de Toussaint.", 0],
    ['Journée nationale de la Paix (Côte d\'Ivoire)', 15, 11, null, 'CI', 8, 'Bonne journée de la Paix',
        "En cette Journée nationale de la Paix, Miyo vous souhaite la paix, l'union et de belles affaires.", 0],
    ['Fête nationale (Burkina Faso)', 11, 12, null, 'BF', 8, 'Bonne fête nationale !',
        "Joyeuse fête nationale à tout le Burkina Faso ! Miyo vous souhaite une belle journée.", 0],
    ['Veille de Noël', 24, 12, null, 'tous', 8, 'Veille de Noël, {prenom} !',
        "C'est souvent une grosse journée : bon courage et très bonnes ventes chez {boutique} !", 0],
    ['Noël', 25, 12, null, 'tous', 8, 'Joyeux Noël {prenom} !',
        "Toute l'équipe Miyo vous souhaite un joyeux Noël, à vous et à vos proches.", 0],
    ["Dernier jour de l'année", 31, 12, null, 'tous', 8, "Dernier jour de l'année !",
        "Bon courage pour cette dernière journée de l'année {prenom}. Pensez à clôturer la caisse ce soir. Bonnes fêtes !", 0],
    // Fêtes qui changent de date chaque année : à vérifier (et à ajouter pour les années suivantes) depuis la console
    ['Fête du Ramadan (Aïd el-Fitr)', 9, 3, 2027, 'tous', 8, 'Bonne fête de Ramadan !',
        "Aïd Moubarak {prenom} ! Miyo vous souhaite une belle fête, à vous et à toute votre famille.", 1],
    ['Pâques', 28, 3, 2027, 'tous', 8, 'Joyeuses Pâques {prenom} !',
        "Miyo vous souhaite de joyeuses fêtes de Pâques, à vous et à vos proches.", 0],
    ['Ascension', 6, 5, 2027, 'tous', 8, "Bonne fête de l'Ascension",
        "Miyo vous souhaite une belle journée de l'Ascension.", 0],
    ['Tabaski', 16, 5, 2027, 'tous', 8, 'Bonne fête de Tabaski !',
        "Bonne fête de Tabaski {prenom} ! Que cette fête apporte la paix et la prospérité à votre famille et à {boutique}.", 1],
];

export async function migrerNotifications(conn) {
    await conn.query(TABLE_ANNONCES);
    await conn.query(TABLE_FETES);
    await conn.query(TABLE_PREFERENCES);
    const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM fetes_push');
    if (Number(n) === 0) {
        await conn.query(
            'INSERT INTO fetes_push (nom, jour, mois, annee, pays, heure, titre, texte, a_confirmer) VALUES ?',
            [FETES]
        );
        console.log(` [Migration] calendrier des fêtes rempli (${FETES.length} fêtes)`);
    }
}

export default migrerNotifications;
