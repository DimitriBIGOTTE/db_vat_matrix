/**
 * VAT Matrix - logique commune (lecture de la matrice, choix de la règle, contrôle).
 * @NApiVersion 2.1
 * @NModuleScope SameAccount
 */
define(['N/search', 'N/record', 'N/runtime', './db_vat_countries', './db_vat_config'], (search, record, runtime, COUNTRIES, CONFIG) => {

    const { INCOTERM_FIELD, CUSTOMER_EXEMPT_FIELD } = CONFIG;

    const MATRIX = {
        type: 'customrecord_db_vat_matrix',
        sub: 'custrecord_db_vat_matrix_sub',
        incoterm: 'custrecord_db_vat_matrix_incoterm',
        country: 'custrecord_db_vat_matrix_ship_to_country',
        taxcode: 'custrecord_db_vat_matrix_tax_code',
        location: 'custrecord_db_vat_matrix_location',
        legal: 'custrecord_db_vat_matrix_legal_notice',
        exempt: 'custrecord_db_vat_matrix_exempt'
    };

    const BODY = {
        status: 'custbody_db_vat_status',
        detail: 'custbody_db_vat_detail',
        override: 'custbody_db_vat_override'
    };

    const STATUS = {
        OK: 'OK',
        FIXED: 'CORRIGE',
        WRONG: 'ANOMALIE',
        NO_RULE: 'SANS REGLE',
        CONFLICT: 'CONFLIT MATRICE',
        MISSING: 'DONNEE MANQUANTE',
        FORCED: 'FORCE',
        IGNORED: 'IGNOREE',
        ERROR: 'ERREUR'
    };

    // Lignes sans tax code
    const SKIP_TYPES = ['Group', 'EndGroup', 'Subtotal', 'Description'];

    const isTrue = (v) => v === true || v === 'T';
    const str = (v) => (v === null || v === undefined ? '' : String(v));

    // ---------------------------------------------------------------- Pays
    const norm = (s) => str(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

    let nameIndex = null;
    const toIso = (label) => {
        if (!nameIndex) {
            nameIndex = {};
            Object.keys(COUNTRIES).forEach((iso) => {
                nameIndex[iso] = iso;
                COUNTRIES[iso].forEach((n) => { nameIndex[norm(n)] = iso; });
            });
        }
        const n = norm(label);
        if (nameIndex[n]) return nameIndex[n];
        // Formats "FR - France" ou "France (FR)"
        const prefix = str(label).match(/^\s*([A-Z]{2})\s*[-:]\s*(.+)$/);
        if (prefix && COUNTRIES[prefix[1]] && nameIndex[norm(prefix[2])] === prefix[1]) return prefix[1];
        const suffix = str(label).match(/^(.+)\(([A-Z]{2})\)\s*$/);
        if (suffix && COUNTRIES[suffix[2]] && nameIndex[norm(suffix[1])] === suffix[2]) return suffix[2];
        return null;
    };

    const getShipCountry = (rec) => {
        try {
            const addr = rec.getSubrecord({ fieldId: 'shippingaddress' });
            const c = addr && addr.getValue({ fieldId: 'country' });
            if (c) return str(c);
        } catch (e) { /* pas d'adresse de livraison sur la transaction */ }
        return str(rec.getValue({ fieldId: 'shipcountry' }));
    };

    // Lu sur la fiche du client de la transaction (pas d'héritage depuis le client parent)
    const isCustomerExempt = (rec) => {
        const id = rec.getValue({ fieldId: 'entity' });
        if (!id) return false;
        const res = search.lookupFields({ type: search.Type.CUSTOMER, id, columns: [CUSTOMER_EXEMPT_FIELD] });
        return isTrue(res[CUSTOMER_EXEMPT_FIELD]);
    };

    // ---------------------------------------------------------------- Matrice
    const asList = (v) => (Array.isArray(v) ? v : str(v).split(',')).map((x) => str(x).trim()).filter(Boolean);

    const loadMatrix = () => {
        const rules = [];
        search.create({
            type: MATRIX.type,
            filters: [['isinactive', 'is', 'F']],
            columns: [search.createColumn({ name: 'internalid', sort: search.Sort.ASC }),
                MATRIX.sub, MATRIX.incoterm, MATRIX.country, MATRIX.taxcode, MATRIX.location, MATRIX.legal, MATRIX.exempt]
        }).run().each((r) => {
            const countryIds = asList(r.getValue({ name: MATRIX.country }));
            let labels = asList(r.getText({ name: MATRIX.country }));
            // Un nom contenant une virgule ("Korea, Republic of") fausse le découpage : lecture directe
            if (labels.length !== countryIds.length) {
                labels = asList(record.load({ type: MATRIX.type, id: r.id }).getText({ fieldId: MATRIX.country }));
            }
            const unknown = labels.filter((l) => !toIso(l));
            rules.push({
                id: Number(r.id),
                sub: str(r.getValue({ name: MATRIX.sub })),
                incoterms: asList(r.getValue({ name: MATRIX.incoterm })),
                hasCountry: countryIds.length > 0,
                countries: labels.map(toIso).filter(Boolean),
                unknownCountries: unknown,
                location: str(r.getValue({ name: MATRIX.location })),
                taxcode: str(r.getValue({ name: MATRIX.taxcode })),
                taxcodeText: str(r.getText({ name: MATRIX.taxcode })),
                legal: str(r.getValue({ name: MATRIX.legal })),
                exempt: isTrue(r.getValue({ name: MATRIX.exempt }))
            });
            return true;
        });
        return rules;
    };

    // ---------------------------------------------------------------- Choix de la règle
    // Exonération : correspondance stricte. Client exonéré -> règles cochées uniquement ; sinon règles non cochées.
    // Autres critères : vide dans la matrice = "tous". La règle la plus précise l'emporte.
    const compare = (rule, ctx) => {
        let score = 0;
        const missing = [];
        const test = (filled, value, ok, label) => {
            if (!filled) return true;
            score++;
            if (!value) { missing.push(label); return true; }
            return ok;
        };
        const ok = test(!!rule.sub, ctx.sub, rule.sub === ctx.sub, 'filiale')
            && test(rule.incoterms.length > 0, ctx.incoterm, rule.incoterms.includes(ctx.incoterm), 'incoterm')
            && test(rule.hasCountry, ctx.country, rule.countries.includes(ctx.country), 'pays de livraison')
            && test(!!rule.location, ctx.location, rule.location === ctx.location, 'entrepôt');
        return ok ? { rule, score, missing } : null;
    };

    const findRule = (rules, ctx) => {
        const hits = rules.filter((r) => r.taxcode && r.exempt === !!ctx.exempt).map((r) => compare(r, ctx)).filter(Boolean);
        const full = hits.filter((h) => !h.missing.length).sort((a, b) => b.score - a.score || a.rule.id - b.rule.id);
        const best = full[0];

        // Aucune règle entièrement satisfaite : cas non couvert par la matrice, on n'y touche pas
        if (!best) return { status: STATUS.NO_RULE };

        // Une règle au moins aussi précise s'appliquerait peut-être si la donnée était renseignée
        const maybe = hits.filter((h) => h.missing.length && h.score >= best.score && h.rule.taxcode !== best.rule.taxcode);
        if (maybe.length) {
            return { status: STATUS.MISSING, msg: `non renseigné : ${[...new Set(maybe.flatMap((h) => h.missing))].join(', ')}` };
        }

        const tied = full.filter((h) => h.score === best.score && h.rule.taxcode !== best.rule.taxcode);
        if (tied.length) {
            return {
                status: STATUS.CONFLICT,
                msg: `règles ${[best, ...tied].map((h) => `#${h.rule.id} (${h.rule.taxcodeText})`).join(' / ')} aussi précises l'une que l'autre`
            };
        }
        return { status: STATUS.OK, rule: best.rule };
    };

    // ---------------------------------------------------------------- Contrôle d'une transaction
    const assertLegacyTax = () => {
        if (['TAX_OVERHAULING', 'SUITETAXENGINE'].some((feature) => runtime.isFeatureInEffect({ feature }))) {
            throw new Error('SuiteTax est actif : ces scripts écrivent le champ "taxcode" des lignes (Legacy Tax uniquement).');
        }
    };

    /** Retourne null si aucune ligne n'est couverte par une règle de la matrice. */
    const evaluate = (rec, matrix) => {
        const sub = str(rec.getValue({ fieldId: 'subsidiary' }));
        const rules = matrix.filter((r) => !r.sub || r.sub === sub);
        if (!rules.length) return null;
        assertLegacyTax();
        if (rules.some((r) => r.incoterms.length) && !rec.getField({ fieldId: INCOTERM_FIELD })) {
            throw new Error(`Champ incoterm "${INCOTERM_FIELD}" introuvable : corriger INCOTERM_FIELD dans db_vat_config.js`);
        }

        const base = {
            sub,
            incoterm: str(rec.getValue({ fieldId: INCOTERM_FIELD })),
            country: getShipCountry(rec),
            exempt: isCustomerExempt(rec)
        };
        const headerLocation = str(rec.getValue({ fieldId: 'location' }));
        const fixes = [];       // { line | fieldId, expected }
        const issues = [];      // { status, msg }
        const used = [];
        const sig = [];         // empreinte de l'écart, pour savoir si une alerte ignorée est toujours la même
        let covered = 0;
        let uncovered = 0;
        const label = (id, read) => {
            if (!id) return 'vide';
            try { return str(read()) || `ID ${id}`; } catch (e) { return `ID ${id}`; } // texte non lisible en beforeSubmit
        };

        const count = rec.getLineCount({ sublistId: 'item' });
        for (let line = 0; line < count; line++) {
            const get = (fieldId) => rec.getSublistValue({ sublistId: 'item', fieldId, line });
            if (SKIP_TYPES.includes(get('itemtype')) || isTrue(get('isclosed'))) continue;

            const res = findRule(rules, { ...base, location: str(get('location')) || headerLocation });
            if (res.status === STATUS.NO_RULE) { uncovered++; continue; }
            covered++;
            if (!res.rule) sig.push(`${line}:${res.status}`);
            if (!res.rule) { issues.push({ status: res.status, msg: `Ligne ${line + 1} : ${res.msg}` }); continue; }
            used.push(res.rule);
            const current = str(get('taxcode'));
            if (current !== res.rule.taxcode) {
                fixes.push({ line, expected: res.rule.taxcode });
                issues.push({
                    status: STATUS.WRONG,
                    msg: `Ligne ${line + 1} : attendu ${res.rule.taxcodeText} (règle #${res.rule.id}), présent ${label(current, () => rec.getSublistText({ sublistId: 'item', fieldId: 'taxcode', line }))}`
                });
                sig.push(`${line}:${current}>${res.rule.taxcode}`);
            }
        }

        if (!covered) return null;

        // Port et manutention : suivent les lignes si elles ont toutes le même tax code attendu
        const codes = [...new Set(used.map((r) => r.taxcode))];
        if (codes.length === 1 && !uncovered && !issues.some((i) => i.status !== STATUS.WRONG)) {
            [['shippingcost', 'shippingtaxcode', 'Port'], ['handlingcost', 'handlingtaxcode', 'Manutention']].forEach(([cost, fieldId, name]) => {
                if (!Number(rec.getValue({ fieldId: cost })) || !rec.getField({ fieldId })) return;
                const current = str(rec.getValue({ fieldId }));
                if (current !== codes[0]) {
                    fixes.push({ fieldId, expected: codes[0] });
                    issues.push({ status: STATUS.WRONG, msg: `${name} : attendu ${used[0].taxcodeText}, présent ${label(current, () => rec.getText({ fieldId }))}` });
                    sig.push(`${fieldId}:${current}>${codes[0]}`);
                }
            });
        }

        const order = [STATUS.WRONG, STATUS.CONFLICT, STATUS.MISSING];
        const status = order.find((x) => issues.some((i) => i.status === x)) || STATUS.OK;
        const context = `Livraison ${base.country || '?'}, client ${base.exempt ? 'exonéré' : 'non exonéré'}`;
        return {
            status,
            fixes,
            issues,
            sig: sig.length ? [base.country, base.incoterm, base.exempt ? 'X' : '', ...sig].join('|') : '',
            detail: issues.length ? [context, ...issues.map((i) => i.msg)].join('\n') : '',
            legal: [...new Set(used.map((r) => r.legal).filter(Boolean))].join('\n')
        };
    };

    return { BODY, STATUS, isTrue, str, loadMatrix, evaluate, findRule, toIso };
});
