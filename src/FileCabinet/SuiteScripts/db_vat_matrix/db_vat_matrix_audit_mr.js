/**
 * VAT Matrix - audit des SO et factures existantes couvertes par la matrice.
 * Alimente la page des alertes. Ne modifie AUCUNE transaction.
 *
 * getInputData : lit les lignes en masse (recherche paginée) et les compare à la matrice en mémoire.
 * map          : n'ouvre que les transactions suspectes, avec le même contrôle que le User Event.
 * @NApiVersion 2.1
 * @NScriptType MapReduceScript
 * @NModuleScope SameAccount
 */
define(['N/search', 'N/record', 'N/runtime', 'N/log', './db_vat_matrix_lib', './db_vat_alerts', './db_vat_config'],
    (search, record, runtime, log, lib, alerts, CONFIG) => {

        const { STATUS, BODY, str, isTrue } = lib;
        const NO_TAX_ITEMS = ['Group', 'EndGroup', 'Subtotal', 'Description'];

        const eachRow = (options, fn) => {
            const paged = search.create(options).runPaged({ pageSize: 1000 });
            paged.pageRanges.forEach(({ index }) => paged.fetch({ index }).data.forEach(fn));
        };

        const loadExemptCustomers = () => {
            const ids = new Set();
            eachRow({ type: search.Type.CUSTOMER, filters: [[CONFIG.CUSTOMER_EXEMPT_FIELD, 'is', 'T']], columns: ['internalid'] },
                (r) => { ids.add(str(r.id)); });
            return ids;
        };

        // Empreinte sans numéro de ligne ni port : dit si une alerte connue correspond toujours à l'écart
        const alertKey = (sig) => {
            const [country, incoterm, exempt, ...tokens] = sig.split('|');
            return [country, incoterm, exempt, ...tokens.filter((t) => /^\d+:/.test(t)).map((t) => t.replace(/^\d+:/, '')).sort()].join('|');
        };

        // Contrôle en mémoire. Le résultat par combinaison de critères est mis en cache.
        const makeChecker = (rules, exemptIds, incotermKnown) => {
            const bySub = {};
            const cache = {};
            const allIncoterms = ['', ...new Set(rules.flatMap((r) => r.incoterms))];
            const find = (ctx) => {
                const key = [ctx.sub, ctx.incoterm, ctx.country, ctx.location, ctx.exempt].join('|');
                if (!cache[key]) {
                    if (!bySub[ctx.sub]) bySub[ctx.sub] = rules.filter((r) => !r.sub || r.sub === ctx.sub);
                    cache[key] = lib.findRule(bySub[ctx.sub], ctx);
                }
                return cache[key];
            };
            return (tran) => {
                const base = { sub: tran.sub, country: tran.country, exempt: exemptIds.has(tran.entity) };
                const run = (incoterm) => {
                    const tokens = [];
                    const codes = new Set();
                    let clean = true; // toutes les lignes ont une règle : le port est contrôlable
                    tran.lines.forEach((l) => {
                        const res = find({ ...base, incoterm, location: l.location || tran.location });
                        if (!res.rule) {
                            clean = false;
                            if (res.status !== STATUS.NO_RULE) tokens.push(res.status);
                            return;
                        }
                        codes.add(res.rule.taxcode);
                        if (l.taxcode !== res.rule.taxcode) tokens.push(`${l.taxcode}>${res.rule.taxcode}`);
                    });
                    return {
                        suspect: tokens.length > 0,
                        key: [base.country, incoterm, base.exempt ? 'X' : '', ...tokens.sort()].join('|'),
                        shipCode: clean && codes.size === 1 ? [...codes][0] : ''
                    };
                };
                if (incotermKnown) return run(tran.incoterm);
                // Incoterm absent de la recherche : suspect si l'un des incoterms possibles donne un écart
                const all = allIncoterms.map(run);
                const ship = [...new Set(all.map((x) => x.shipCode))];
                return { suspect: all.some((x) => x.suspect), key: null, shipCode: ship.length === 1 ? ship[0] : '?' };
            };
        };

        const getInputData = () => {
            const start = Date.now();
            const days = parseInt(runtime.getCurrentScript().getParameter({ name: 'custscript_db_vat_audit_days' }), 10) || 90;
            const rules = lib.loadMatrix().filter((r) => r.taxcode);
            const known = alerts.active();
            const closedPeriods = alerts.closedPeriods();
            let closed = 0;
            const todo = {};
            const push = (id, recordType) => { todo[id] = { recordType, id }; };

            const seen = new Set();
            const shipping = {}; // transactions conformes dont le port reste à comparer
            let lines = 0;

            const scope = [
                ['type', 'anyof', 'SalesOrd', 'CustInvc'], 'AND',
                ['trandate', 'onorafter', `daysago${days}`], 'AND',
                // SO annulées, clôturées ou entièrement facturées : c'est la facture qui compte
                ['status', 'noneof', 'SalesOrd:C', 'SalesOrd:G', 'SalesOrd:H']
            ];
            if (rules.every((r) => r.sub)) {
                scope.push('AND', ['subsidiary', 'anyof', [...new Set(rules.map((r) => r.sub))]]);
            }
            const needIncoterm = rules.some((r) => r.incoterms.length);

            const readLines = (withIncoterm) => {
                const check = makeChecker(rules, loadExemptCustomers(), withIncoterm || !needIncoterm);
                let tran = null;
                const close = () => {
                    if (!tran) return;
                    const { id, type } = tran;
                    seen.add(id);
                    if (tran.closed) { closed++; return; } // l'alerte éventuelle reste en l'état, masquée sur la page
                    const alert = known[id];
                    const res = tran.forced ? { suspect: false, shipCode: '' } : check(tran);
                    if (!res.suspect) {
                        if (alert) push(id, type);                                     // peut-être réglée : à confirmer
                        else if (res.shipCode) shipping[id] = { type, code: res.shipCode };
                    } else if (!alert || res.key === null || alertKey(alert.sig) !== res.key) {
                        push(id, type);                                                // écart nouveau ou modifié
                    }
                };
                const columns = [
                    search.createColumn({ name: 'internalid', sort: search.Sort.ASC }),
                    'mainline', 'subsidiary', 'entity', 'shipcountry', 'location', 'taxcode', 'item', 'postingperiod', BODY.override,
                    search.createColumn({ name: 'type', join: 'item' })
                ];
                if (withIncoterm) columns.push(CONFIG.INCOTERM_FIELD);
                eachRow({
                    type: search.Type.TRANSACTION,
                    filters: [...scope, 'AND', ['taxline', 'is', 'F'], 'AND', ['cogs', 'is', 'F'], 'AND', ['shipping', 'is', 'F']],
                    columns
                }, (r) => {
                    lines++;
                    const get = (name) => str(r.getValue({ name }));
                    const id = str(r.id);
                    if (!tran || tran.id !== id) {
                        close();
                        tran = { id, type: str(r.recordType), location: '', forced: false, lines: [],
                            closed: str(r.recordType) === record.Type.INVOICE && closedPeriods.has(get('postingperiod')),
                            sub: get('subsidiary'), entity: get('entity'), country: get('shipcountry'),
                            incoterm: withIncoterm ? get(CONFIG.INCOTERM_FIELD) : '' };
                    }
                    if (get('mainline') === '*' || get('mainline') === 'T') {
                        tran.location = get('location');
                        tran.entity = get('entity');
                        tran.forced = isTrue(r.getValue({ name: BODY.override }));
                    } else if (get('item') && !NO_TAX_ITEMS.includes(str(r.getValue({ name: 'type', join: 'item' })))) {
                        tran.lines.push({ location: get('location'), taxcode: get('taxcode') });
                    }
                });
                close();
            };

            // Port : la ligne de port porte son propre tax code
            let shipUnknown = 0;
            const readShipping = () => {
                const empty = [];
                let readable = false;
                eachRow({
                    type: search.Type.TRANSACTION,
                    filters: [...scope, 'AND', ['mainline', 'is', 'F'], 'AND', ['shipping', 'is', 'T']],
                    columns: ['taxcode', 'amount']
                }, (r) => {
                    const code = str(r.getValue({ name: 'taxcode' }));
                    if (code) readable = true;
                    const s = shipping[str(r.id)];
                    if (!s || !Number(r.getValue({ name: 'amount' }))) return;
                    if (!code) empty.push(str(r.id));
                    else if (code !== s.code) push(str(r.id), s.type);
                });
                // Un port sans tax code est un écart, sauf si la recherche ne renvoie jamais ce champ
                if (readable) empty.forEach((id) => push(id, shipping[id].type));
                else shipUnknown = empty.length;
            };

            if (rules.length) {
                try {
                    readLines(needIncoterm);
                } catch (e) {
                    // Le champ incoterm existe sur la transaction mais pas forcément dans les recherches
                    if (!needIncoterm || e.name !== 'SSS_INVALID_SRCH_COL' || !str(e.message).includes(CONFIG.INCOTERM_FIELD)) throw e;
                    log.audit({ title: 'VAT audit', details: `Champ ${CONFIG.INCOTERM_FIELD} absent des recherches : davantage de transactions seront ouvertes.` });
                    readLines(false);
                }
                try {
                    readShipping();
                } catch (e) {
                    log.error({ title: 'VAT audit - port non contrôlé', details: e });
                }
            }
            // Alertes hors période, SO facturées depuis, ou règle retirée de la matrice
            const others = Object.keys(known).filter((id) => !seen.has(id));
            for (let i = 0; i < others.length; i += 1000) {
                const ids = others.slice(i, i + 1000);
                const skip = new Set();
                eachRow({
                    type: search.Type.TRANSACTION,
                    filters: [['internalid', 'anyof', ids], 'AND', ['mainline', 'is', 'T']],
                    columns: ['postingperiod']
                }, (r) => {
                    if (str(r.recordType) === record.Type.INVOICE && closedPeriods.has(str(r.getValue({ name: 'postingperiod' })))) skip.add(str(r.id));
                });
                ids.filter((id) => !skip.has(id)).forEach((id) => push(id, known[id].type));
            }

            const list = Object.values(todo);
            log.audit({
                title: 'VAT audit - lecture terminée',
                details: `${seen.size} transaction(s), ${lines} ligne(s) lues en ${Math.round((Date.now() - start) / 1000)} s ; `
                    + `${closed} facture(s) de période clôturée écartée(s) ; ${list.length} à ouvrir ; port non vérifiable : ${shipUnknown}`
            });
            return list;
        };

        const map = (context) => {
            const row = JSON.parse(context.value);
            if (row.values) return; // entrée préparée par l'ancienne version, encore en cours au moment de la mise à jour
            let rec;
            try {
                rec = record.load({ type: row.recordType, id: row.id });
            } catch (e) {
                if (e.name !== 'RCRD_DSNT_EXIST') throw e;
                alerts.sync(row.recordType, row.id, null); // transaction supprimée depuis
                return;
            }
            if (alerts.isClosedPeriod(rec)) return;
            const forced = isTrue(rec.getValue({ fieldId: BODY.override }));
            const res = forced ? null : lib.evaluate(rec, lib.loadMatrix());
            const state = alerts.sync(row.recordType, row.id, res);
            context.write({ key: row.id, value: state || 'CONFORME' });
        };

        const summarize = (summary) => {
            const n = {};
            let errors = 0;
            summary.output.iterator().each((key, value) => { n[value] = (n[value] || 0) + 1; return true; });
            if (summary.inputSummary.error) log.error({ title: 'VAT audit - recherche', details: summary.inputSummary.error });
            summary.mapSummary.errors.iterator().each((key, err) => {
                errors++;
                if (errors <= 50) log.error({ title: `VAT audit - entrée ${key}`, details: err });
                return true;
            });
            log.audit({
                title: 'VAT audit terminé',
                details: `Transactions ouvertes : ${n[alerts.STATE.OPEN] || 0} en écart, ${n[alerts.STATE.IGNORED] || 0} ignorée(s), ${n.CONFORME || 0} conforme(s), ${errors} erreur(s)`
            });
        };

        return { getInputData, map, summarize };
    });
