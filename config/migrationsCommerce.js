// config/migrationsCommerce.js
//
// Outils du commerçant (nouvelles tables, aucune table existante n'est touchée) :
// 1. demandes_produits : le « cahier » des produits que les clients demandent et qu'on n'a pas
//    (ou plus) en stock. On voit ce qui est le plus demandé, on le commande, et Miyo prévient
//    quand il revient en stock pour rappeler les clients.
// 2. brouillons_commande : une commande fournisseur commencée et pas encore validée est gardée
//    sur le serveur ; on la reprend plus tard, sur l'ordinateur ou le téléphone.
// 3. rappels : les tâches à ne pas oublier (« payer le loyer », « appeler le fournisseur »),
//    avec une notification sur le téléphone à l'heure choisie, une seule fois ou chaque jour/semaine/mois.

const TABLE_DEMANDES = `
CREATE TABLE IF NOT EXISTS demandes_produits (
    id_demande INT AUTO_INCREMENT PRIMARY KEY,
    id_utilisateur INT NOT NULL,
    id_produit INT NULL,                       -- produit du catalogue (vide : produit qu'on n'a pas du tout)
    libelle VARCHAR(150) NOT NULL,             -- ce que le client a demandé (ou le nom du produit)
    cle VARCHAR(160) NOT NULL,                 -- pour regrouper : p:<id> ou t:<libellé simplifié>
    quantite INT NOT NULL DEFAULT 1,
    nomclient VARCHAR(150) NULL,
    telephone VARCHAR(30) NULL,
    note VARCHAR(255) NULL,
    stock_demande DECIMAL(15,3) NULL,          -- stock du produit au moment de la demande
    statut ENUM('attente', 'commandee', 'arrivee', 'servie', 'abandonnee') NOT NULL DEFAULT 'attente',
    date_arrivee DATETIME NULL,
    date_cloture DATETIME NULL,
    cree_par_type ENUM('utilisateur', 'employe') NOT NULL DEFAULT 'utilisateur',
    cree_par_id INT NULL,
    cree_par_nom VARCHAR(150) NULL,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    date_maj DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_demande_boutique (id_utilisateur, statut, date_creation),
    INDEX idx_demande_produit (id_utilisateur, id_produit),
    INDEX idx_demande_cle (id_utilisateur, cle),
    CONSTRAINT fk_demande_utilisateur FOREIGN KEY (id_utilisateur)
        REFERENCES utilisateurs(id_utilisateur) ON DELETE CASCADE
)`;

const TABLE_BROUILLONS = `
CREATE TABLE IF NOT EXISTS brouillons_commande (
    id_brouillon INT AUTO_INCREMENT PRIMARY KEY,
    id_utilisateur INT NOT NULL,
    destination VARCHAR(30) NOT NULL DEFAULT 'magasin',   -- 'magasin' ou 'e:<id_entrepot>'
    id_fournisseur INT NULL,
    fournisseur_nom VARCHAR(150) NULL,
    nb_lignes INT NOT NULL DEFAULT 0,
    montant DECIMAL(15,2) NOT NULL DEFAULT 0,
    contenu MEDIUMTEXT NOT NULL,                          -- { id_fournisseur, date_commande, lignes: [...] }
    id_employe INT NULL,
    auteur VARCHAR(150) NULL,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    date_maj DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_brouillon_boutique (id_utilisateur, destination, date_maj),
    CONSTRAINT fk_brouillon_utilisateur FOREIGN KEY (id_utilisateur)
        REFERENCES utilisateurs(id_utilisateur) ON DELETE CASCADE
)`;

const TABLE_RAPPELS = `
CREATE TABLE IF NOT EXISTS rappels (
    id_rappel INT AUTO_INCREMENT PRIMARY KEY,
    id_utilisateur INT NOT NULL,
    titre VARCHAR(150) NOT NULL,
    note VARCHAR(500) NULL,
    date_rappel DATETIME NOT NULL,             -- prochaine fois (pour un rappel qui se répète)
    repetition ENUM('aucune', 'jour', 'semaine', 'mois') NOT NULL DEFAULT 'aucune',
    pour_type ENUM('utilisateur', 'employe') NOT NULL DEFAULT 'utilisateur',
    pour_id INT NULL,                          -- employé concerné (vide : le patron)
    pour_nom VARCHAR(150) NULL,
    statut ENUM('a_faire', 'fait') NOT NULL DEFAULT 'a_faire',
    notifie_pour DATETIME NULL,                -- date du rappel déjà envoyé en notification (anti-doublon)
    fait_le DATETIME NULL,
    fait_par_nom VARCHAR(150) NULL,
    nb_faits INT NOT NULL DEFAULT 0,
    cree_par_type ENUM('utilisateur', 'employe') NOT NULL DEFAULT 'utilisateur',
    cree_par_id INT NULL,
    cree_par_nom VARCHAR(150) NULL,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    date_maj DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_rappel_boutique (id_utilisateur, statut, date_rappel),
    INDEX idx_rappel_echeance (statut, date_rappel),
    CONSTRAINT fk_rappel_utilisateur FOREIGN KEY (id_utilisateur)
        REFERENCES utilisateurs(id_utilisateur) ON DELETE CASCADE
)`;

export async function migrerCommerce(conn) {
    await conn.query(TABLE_DEMANDES);
    await conn.query(TABLE_BROUILLONS);
    await conn.query(TABLE_RAPPELS);
}

export default migrerCommerce;
