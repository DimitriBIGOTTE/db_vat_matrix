// Ajoute la case "Exonération de TVA" à la définition importée de la VAT Matrix.
// Usage, depuis la racine du projet : node tools/add_exempt_field.js
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'src');
const file = path.join(root, 'Objects', 'customrecord_db_vat_matrix.xml');
const manifest = path.join(root, 'manifest.xml');
const FIELD = 'custrecord_db_vat_matrix_exempt';

if (!fs.existsSync(file)) {
    console.error('customrecord_db_vat_matrix.xml absent de src/Objects : importez d\'abord la matrice (README, étape 2).');
    process.exit(1);
}
const xml = fs.readFileSync(file, 'utf8');
if (xml.includes(`scriptid="${FIELD}"`)) {
    console.log('Champ déjà présent.');
} else {
    const end = '</customrecordcustomfields>';
    if (xml.split(end).length !== 2) {
        console.error('Structure inattendue : aucun changement.');
        process.exit(1);
    }
    const field = `  <customrecordcustomfield scriptid="${FIELD}">
      <accesslevel>2</accesslevel>
      <applyformatting>F</applyformatting>
      <defaultchecked>F</defaultchecked>
      <displaytype>NORMAL</displaytype>
      <fieldtype>CHECKBOX</fieldtype>
      <help>Cochée : règle réservée aux clients exonérés. Décochée : règle réservée aux autres clients.</help>
      <ismandatory>F</ismandatory>
      <label>Exonération de TVA</label>
      <searchlevel>2</searchlevel>
      <showinlist>T</showinlist>
      <storevalue>T</storevalue>
    </customrecordcustomfield>
  `;
    fs.writeFileSync(file, xml.replace(end, () => field + end));
    console.log('Champ ajouté à customrecord_db_vat_matrix.xml.');
}
// La matrice fait maintenant partie du projet : ce n'est plus une dépendance externe
const m = fs.readFileSync(manifest, 'utf8');
fs.writeFileSync(manifest, m.replace(/\s*<object>customrecord_db_vat_matrix<\/object>/, '').replace(/\s*<objects>\s*<\/objects>/, ''));
