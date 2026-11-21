const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const publicRoot = fs.existsSync(path.join(root, 'dist')) ? path.join(root, 'dist') : root;
const data = JSON.parse(fs.readFileSync(path.join(root, 'data/ultrasound-summary.json'), 'utf8'));
const cases = data.cases;
const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return (sorted[middle - 1] + sorted[middle]) / 2;
};
if (cases.length !== data.cases_evaluated ||
    Math.abs(median(cases.map(c => c.native_mm)) - data.cohort.median_of_case_medians_native_mm) > .001 ||
    Math.abs(median(cases.map(c => c.registered_mm)) - data.cohort.median_of_case_medians_registered_mm) > .001 ||
    cases.filter(c => c.registered_mm < c.native_mm).length !== data.cohort.cases_with_lower_heldout_median) {
  throw new Error('Cohort summary does not match case results.');
}

const width = 1120, height = 770, left = 112, right = 1060, top = 104, step = 27;
const x = value => left + value / 20 * (right - left);
const svg = [
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title desc">`,
  '<title id="title">Held-out MRI–ultrasound registration error in 22 RESECT cases</title>',
  '<desc id="desc">Each row connects the as-acquired and after-fit median three-dimensional target registration errors. The error fell in 20 of 22 cases; Cases 07 and 24 worsened.</desc>',
  '<rect width="1120" height="770" fill="#f7f8fb"/>',
  '<text x="36" y="40" font-family="Arial,sans-serif" font-size="22" font-weight="700" fill="#191c23">Held-out landmark error by case</text>',
  '<text x="36" y="64" font-family="Arial,sans-serif" font-size="14" fill="#626a78">Median 3D target registration error · lower is better</text>',
  '<circle cx="750" cy="39" r="6" fill="#8d96a7"/><text x="764" y="44" font-family="Arial,sans-serif" font-size="14" fill="#414856">As acquired</text>',
  '<circle cx="905" cy="39" r="6" fill="#204bd6"/><text x="919" y="44" font-family="Arial,sans-serif" font-size="14" fill="#414856">After fit</text>',
  ...[0,5,10,15,20].flatMap(tick => [
    `<line x1="${x(tick)}" y1="90" x2="${x(tick)}" y2="${top + step * cases.length + 8}" stroke="#dce1ea"/>`,
    `<text x="${x(tick)}" y="${top + step * cases.length + 32}" text-anchor="middle" font-family="Arial,sans-serif" font-size="13" fill="#626a78">${tick}</text>`
  ]),
  ...cases.flatMap((c, i) => {
    const y = top + i * step;
    const color = c.improved ? '#204bd6' : '#c4433d';
    return [
      `<text x="36" y="${y + 5}" font-family="Arial,sans-serif" font-size="14" fill="#323844">Case ${String(c.case).padStart(2, '0')}</text>`,
      `<line x1="${x(c.native_mm)}" y1="${y}" x2="${x(c.registered_mm)}" y2="${y}" stroke="${c.improved ? '#a4b4e9' : '#dfaaa6'}" stroke-width="3"/>`,
      `<circle cx="${x(c.native_mm)}" cy="${y}" r="5.5" fill="#8d96a7"/>`,
      `<circle cx="${x(c.registered_mm)}" cy="${y}" r="6.5" fill="${color}"/>`
    ];
  }),
  '<text x="586" y="746" text-anchor="middle" font-family="Arial,sans-serif" font-size="14" fill="#414856">Median error on held-out points (mm)</text>',
  '</svg>'
].join('\n') + '\n';
fs.writeFileSync(path.join(publicRoot, 'media/ultrasound-case-errors.svg'), svg);

const pagePath = path.join(publicRoot, 'ultrasound-registration/index.html');
let page = fs.readFileSync(pagePath, 'utf8');
const rows = cases.map(c => {
  const change = c.registered_mm - c.native_mm;
  return `<tr><th scope="row">${String(c.case).padStart(2, '0')}</th><td>${c.heldout_count}</td><td>${c.native_mm.toFixed(3)}</td><td>${c.registered_mm.toFixed(3)}</td><td class="${c.improved ? 'improved' : 'worsened'}">${change > 0 ? '+' : ''}${change.toFixed(3)}</td></tr>`;
}).join('\n');
const start = '<!-- CASE_ROWS_START -->', end = '<!-- CASE_ROWS_END -->';
if (!page.includes(start) || !page.includes(end)) throw new Error('Case table markers are missing.');
page = page.replace(new RegExp(`${start}[\\s\\S]*?${end}`), `${start}\n${rows}\n${end}`);
fs.writeFileSync(pagePath, page);
console.log(`Prepared ultrasound chart and ${cases.length} case rows.`);
