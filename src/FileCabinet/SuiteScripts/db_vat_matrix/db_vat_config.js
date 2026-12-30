/**
 * VAT Matrix - SEUL fichier à adapter à votre compte.
 * @NApiVersion 2.1
 * @NModuleScope SameAccount
 */
define([], () => ({
    // Champ d'en-tête SO / facture qui porte l'incoterm. Il doit utiliser la MÊME
    // liste "Incoterm" que la matrice (la comparaison se fait sur les ID internes).
    INCOTERM_FIELD: 'custbody_bb_incotermtrans',
    // Case "Exonération de TVA" de la fiche client
    CUSTOMER_EXEMPT_FIELD: 'custentity_db_vat_exempt',
    // Mention légale : champ rempli sur les SO / sur les factures
    LEGAL_FIELD_SO: 'custbody_db_vat_legal_notice',
    LEGAL_FIELD_INVOICE: 'custbody_bb_legal_notice'
}));
