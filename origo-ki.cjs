const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { exec, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const motifDirectory = path.join(__dirname, 'Vorlage');
const pictureTypes = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp' };
const legacyMotifFile = /^[0-9a-f-]{36}\.json$/i;
let motifQueue = Promise.resolve();

// SVG files in „Vorlage“ act as examples for the local AI: same word rules as in index.html.
const motifStopWords = new Set('bitte zeichne zeichnen erstelle erstellen male erzeuge mir einen ein eine den die das der dem mit und von in aus vorlage svg'.split(' '));
const svgMotifLimit = 3 * 1024 * 1024;
function motifWords(text) {
  return [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => !motifStopWords.has(word)))].sort();
}

function motifFilename(label, files, current = '', extension = '.json') {
  let name = label.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[ .]+$/g, '') || 'Vorlage';
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(name)) name = '_' + name;
  const taken = new Set(files.filter(file => file !== current).map(file => file.toLowerCase()));
  let filename = name + extension;
  for (let count = 2; taken.has(filename.toLowerCase()); count++) filename = name + ' (' + count + ')' + extension;
  return filename;
}

async function updateMotifs({ action, key, label, words, objects }) {
  const entries = [];
  const files = await fs.readdir(motifDirectory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const file of files.filter(name => /\.json$/i.test(name))) {
    let motif;
    try { motif = JSON.parse(await fs.readFile(path.join(motifDirectory, file), 'utf8')); } catch { continue; }
    if (typeof motif?.label !== 'string' || !Array.isArray(motif.words) || !Array.isArray(motif.objects)) continue;
    entries.push({ file, motif });
  }
  for (const file of files.filter(name => /\.svg$/i.test(name))) {
    const label = file.replace(/\.svg$/i, '').replace(/[_-]+/g, ' ').trim();
    const words = motifWords(label);
    if (!words.length) continue;
    try {
      const svgPath = path.join(motifDirectory, file);
      if ((await fs.stat(svgPath)).size > svgMotifLimit) continue;
      entries.push({ file, motif: { label, words, svg: await fs.readFile(svgPath, 'utf8') } });
    } catch {}
  }
  const list = () => [200, { motifs: entries.map(entry => entry.motif)
    .sort((a, b) => a.label.localeCompare(b.label, 'de')) }];
  if (action === 'list') {
    for (const entry of entries.filter(item => legacyMotifFile.test(item.file))) {
      const filename = motifFilename(entry.motif.label, files, entry.file);
      if (filename === entry.file) continue;
      const before = path.join(motifDirectory, entry.file);
      const after = path.join(motifDirectory, filename);
      await fs.link(before, after);
      try { await fs.unlink(before); } catch (error) {
        await fs.unlink(after);
        throw error;
      }
      files[files.indexOf(entry.file)] = filename;
      entry.file = filename;
    }
    return list();
  }
  const entry = entries.find(item => item.motif.words.join(' ') === key);
  if (action === 'delete') {
    if (!entry) return list();
    await fs.unlink(path.join(motifDirectory, entry.file));
    entries.splice(entries.indexOf(entry), 1);
    return list();
  }
  if (!['save', 'import', 'rename'].includes(action) || typeof label !== 'string' ||
      !label.trim() || label.length > 80 || !Array.isArray(words) || !words.length ||
      words.length > 80 || !words.every(word => typeof word === 'string' && /^[\p{L}\p{N}]+$/u.test(word) && word.length <= 80)) {
    return [400, { error: 'Der Motivname ist ungültig.' }];
  }
  const matching = entries.find(item => item.motif.words.join(' ') === words.join(' '));
  if (action === 'import' && matching) return list();
  if (action === 'rename' && !entry) return [404, { error: 'Die Vorlage ist nicht mehr vorhanden.' }];
  if (action === 'rename' && matching && matching !== entry) {
    return [409, { error: 'Es gibt bereits eine Vorlage mit diesem Motivnamen.' }];
  }
  if (action === 'rename' && typeof entry.motif.svg === 'string') {
    const filename = motifFilename(label, files, entry.file, '.svg');
    if (filename !== entry.file) await fs.rename(path.join(motifDirectory, entry.file), path.join(motifDirectory, filename));
    entry.file = filename;
    entry.motif = { ...entry.motif, label, words };
    return list();
  }
  const shapes = action === 'rename' ? entry.motif.objects : objects;
  if (!Array.isArray(shapes) || !shapes.length || shapes.length > 64 ||
      !shapes.every(object => object?.type === 'shape')) {
    return [400, { error: 'Die Vorlage muss 1 bis 64 Formen enthalten.' }];
  }
  // Never overwrite a user's SVG example with a saved JSON motif of the same name.
  const target = (action === 'rename' ? entry : typeof matching?.motif.svg === 'string' ? undefined : matching) ?? {};
  const filename = motifFilename(label, files, target.file);
  const motif = { label, words, objects: shapes };
  await fs.mkdir(motifDirectory, { recursive: true });
  const destination = path.join(motifDirectory, filename);
  const previous = target.file && path.join(motifDirectory, target.file);
  const temporary = path.join(motifDirectory, randomUUID() + '.tmp');
  try {
    await fs.writeFile(temporary, JSON.stringify(motif, null, 2) + '\n', 'utf8');
    if (previous && target.file.toLowerCase() === filename.toLowerCase()) {
      await fs.rename(temporary, previous);
      if (previous !== destination) await fs.rename(previous, destination);
    } else {
      await fs.link(temporary, destination);
      if (previous) {
        try { await fs.unlink(previous); } catch (error) {
          await fs.unlink(destination);
          throw error;
        }
      }
    }
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
  if (!target.motif) entries.push(target);
  target.file = filename;
  target.motif = motif;
  return list();
}

function manageMotifs(data) {
  const operation = motifQueue.then(() => updateMotifs(data));
  motifQueue = operation.catch(() => {});
  return operation.catch(() => [500, { error: 'Der Ordner „Vorlage“ konnte nicht gelesen oder beschrieben werden.' }]);
}

const allowedShapes = ['rect', 'square', 'triangle', 'triangleLeft', 'triangleRight', 'diamond', 'ellipse', 'line',
  'circleSegment', 'curvedBand', 'freeform', 'freehand', 'polygon', 'circleSector', 'arrowRight', 'arrowLeft', 'arrowBoth'];
const numeric = { type: 'number' };
const freeformNode = { type: 'array', minItems: 2, maxItems: 6, items: { type: 'number', minimum: 0, maximum: 100 } };
const properties = {
  shape: { type: 'string', enum: allowedShapes },
  x: numeric, y: numeric, width: numeric, height: numeric, rotation: numeric,
  color: { type: 'string' }, fill: { type: ['string', 'null'] },
  stroke: { type: 'number', minimum: 0, maximum: 10 },
  opacity: { type: 'integer', minimum: 0, maximum: 100 },
  gradient: { type: 'object', additionalProperties: false, required: ['type', 'colors'], properties: {
    type: { type: 'string', enum: ['linear', 'radial'] },
    colors: { type: 'array', minItems: 2, maxItems: 4, items: { type: 'string' } },
    angle: numeric
  } },
  sides: { type: 'integer', minimum: 3, maximum: 9 },
  sectorAngle: { type: 'number', minimum: 1, maximum: 360 },
  fillRule: { type: 'string', enum: ['nonzero', 'evenodd'] },
  pathSubpaths: { type: 'array', maxItems: 16, items: {
    type: 'object', additionalProperties: false, required: ['closed', 'nodes'], properties: {
      closed: { type: 'boolean' }, nodes: { type: 'array', minItems: 2, maxItems: 32, items: freeformNode }
    }
  } },
  strokePoints: { type: 'array', minItems: 2, maxItems: 24, items: {
    type: 'array', minItems: 2, maxItems: 2, items: { type: 'number', minimum: 0, maximum: 100 }
  } },
  pathClosed: { type: 'boolean' },
  pathNodes: { type: 'array', minItems: 2, maxItems: 64, items: freeformNode }
};
const schema = {
  type: 'object', additionalProperties: false, required: ['shapes'],
  properties: { shapes: { type: 'array', minItems: 1, maxItems: 32, items: {
    type: 'object', properties, required: ['shape', 'x', 'y', 'width', 'height', 'rotation', 'color', 'fill'], additionalProperties: false
  } } }
};
const drawingInstructions = 'Erzeuge eine zusammenhängende, gut erkennbare Zeichnung für einen Vektoreditor. ' +
  'Setze die Teile aneinander und verwende für übereinanderliegende Teile kontrastierende Füllfarben. ' +
  'Schwarz oder Dunkelgrau ist normalerweise nur die Kontur. Bei „nur Umriss“ verwende fill:null. ' +
  'Zerlege das verlangte Motiv in eine charakteristische Silhouette und erkennbare Einzelteile. Wähle die Form für jedes Teil separat. ' +
  'Übertrage aus dem Beispiel nur die für das gewünschte Motiv passenden Formen und Anordnungen. ' +
  'X und Y sind die obere linke Ecke in Millimetern, X nach rechts, Y nach unten. ' +
  'Drehung in Grad im Uhrzeigersinn um die Mitte. Lasse mindestens 8 mm Abstand vom Blattrand, auch gedreht. ' +
  'Formen stehen in Zeichenreihenfolge von hinten nach vorne. triangle zeigt nach oben. ' +
  'square benötigt gleiche Breite und Höhe. line ist horizontal in der Mitte seiner Box, height immer 4, Drehung für diagonale Linien. ' +
  'circleSegment ist ein offener Kreisbogen. width ist der Durchmesser, height die Bogenhöhe bis maximal width/2. ' +
  'curvedBand ist ein flaches, nach unten gebogenes Band, zum Beispiel für die Streifen am Hinterleib einer Biene. ' +
  'freeform erfordert pathClosed (true für geschlossene Umrisse) und pathNodes. Jeder Knoten ist [x,y] für Ecken oder [x,y,inX,inY,outX,outY] für Kurvengriffe, alle Werte relativ zur Form von 0 bis 100. ' +
  'Für Löcher oder mehrteilige Umrisse (z. B. Ring, Fenster in einer Fläche) ergänze bei freeform pathSubpaths als Liste von {closed, nodes} im selben Koordinatensystem und fillRule:"evenodd". ' +
  'freehand ist ein geglätteter Freihandstrich. Verwende strokePoints als geordnete Liste von [x,y] in der Objektbox von 0 bis 100, fill:null und stroke in mm. ' +
  'polygon ist ein regelmäßiges Vieleck mit sides Ecken (3 bis 9). circleSector ist ein Tortenstück mit sectorAngle in Grad, width = height = Durchmesser. ' +
  'arrowRight, arrowLeft und arrowBoth sind waagerechte Pfeile, width ist die Länge, height immer 4, Drehung für andere Richtungen. ' +
  'stroke ist die Linienstärke in mm (0 = keine Kontur). opacity ist die Deckkraft in Prozent. ' +
  'Für Farbverläufe ergänze gradient {type:"linear" oder "radial", colors:[2 bis 4 Farben #RRGGBB], angle in Grad, 0 = von links nach rechts, 90 = von oben nach unten}. ' +
  'Für Schwarz-Weiß-Porträts verwende kräftige äußere Konturen und feinere Striche für Augen, Lippen, Haarsträhnen und Schatten. ' +
  'color und fill sind #RRGGBB, fill ist null für nur Umriss. Verwende einfache Formen und präzise zusammenpassende Koordinaten.';

function drawingPart(shape, x, y, width, height, fill, rotation = 0, color = fill ?? '#211912') {
  return { shape, x, y, width, height, rotation, color, fill };
}

const houseOutline = '#251d1a';
const housePart = (shape, x, y, width, height, fill, rotation = 0) =>
  drawingPart(shape, x, y, width, height, fill, rotation, houseOutline);

function houseWindow(x, y, size, sill = false) {
  const half = size / 2;
  const pieces = [
    housePart('square', x, y, size, size, '#8ee2eb'),
    housePart('line', x, y + half - 2, size, 4, null),
    housePart('line', x, y + half - 2, size, 4, null, 90)
  ];
  if (sill) pieces.push(housePart('rect', x - 2, y + size, size + 4, 3, '#a35b36'));
  return pieces;
}

const exampleHouse = { shapes: [
  housePart('ellipse', 33, 155, 44, 49, '#5cb84c'),
  housePart('ellipse', 139, 165, 34, 39, '#419046'),
  housePart('ellipse', 153, 181, 24, 23, '#5cb84c'),
  housePart('rect', 132, 84, 15, 54, '#f5ae31'),
  housePart('rect', 130, 81, 19, 7, '#ffd28c'),
  housePart('triangle', 43, 73, 124, 66, '#37afb6'),
  housePart('triangle', 56, 83, 98, 47, '#d65e49'),
  housePart('rect', 56, 130, 98, 74, '#ffc45c'),
  housePart('rect', 56, 197, 98, 7, '#a35b36'),
  housePart('rect', 91, 150, 28, 47, '#fff0d6'),
  housePart('rect', 95, 154, 20, 43, '#f3e7d4'),
  housePart('ellipse', 110, 175, 2.5, 3.5, '#a35b36'),
  ...houseWindow(95, 105, 20, true),
  ...houseWindow(65, 151, 19, true),
  ...houseWindow(126, 151, 19, true)
] };

const exampleBee = { shapes: [
  drawingPart('ellipse', 45, 114, 43, 35, '#a1dce3'),
  drawingPart('ellipse', 120, 114, 43, 35, '#a1dce3'),
  drawingPart('circleSegment', 77, 68, 26, 12, null),
  drawingPart('circleSegment', 106, 68, 26, 12, null),
  drawingPart('ellipse', 74, 77, 6, 6, '#211912'),
  drawingPart('ellipse', 129, 77, 6, 6, '#211912'),
  drawingPart('triangle', 98, 171, 13, 17, '#211912', 180),
  drawingPart('ellipse', 78, 123, 53, 56, '#211912'),
  drawingPart('curvedBand', 79, 136, 51, 15, '#ffc83d'),
  drawingPart('curvedBand', 82, 153, 45, 13, '#ffc83d'),
  drawingPart('ellipse', 77, 80, 55, 55, '#ffc83d'),
  drawingPart('ellipse', 87, 107, 8, 8, '#211912'),
  drawingPart('ellipse', 114, 107, 8, 8, '#211912'),
  drawingPart('ellipse', 88.5, 108.5, 2, 2, '#ffffff'),
  drawingPart('ellipse', 115.5, 108.5, 2, 2, '#ffffff'),
  drawingPart('ellipse', 84, 119, 8, 4, '#fa9b64'),
  drawingPart('ellipse', 117, 119, 8, 4, '#fa9b64'),
  drawingPart('circleSegment', 99, 104, 15, 3, null, 180)
] };

const carOutline = '#182637';
const carPart = (shape, x, y, width, height, fill) =>
  ({ ...drawingPart(shape, x, y, width, height, fill, 0, carOutline), stroke: 0.7 });
const carPath = (x, y, width, height, fill, pathNodes) =>
  ({ ...carPart('freeform', x, y, width, height, fill), pathClosed: true, pathNodes });
const exampleCar = { shapes: [
  carPath(35, 115, 140, 61, '#ffd400', [
    [0, 79], [7, 56, 1, 64, 13, 49], [24, 46], [42, 9, 35, 17, 53, 0],
    [69, 3, 60, 0, 78, 4], [85, 23, 80, 12, 91, 37],
    [98, 68, 96, 51, 100, 78], [100, 94], [92, 100], [4, 100], [0, 96]
  ]),
  carPath(73, 123, 42, 22, '#80cbe7', [[0, 100], [30, 25], [61, 4], [100, 0], [100, 100]]),
  carPath(118, 123, 36, 22, '#80cbe7', [[0, 0], [59, 14], [87, 58], [100, 100], [0, 100]]),
  { ...carPart('freeform', 75, 123, 42, 51, null), pathClosed: false,
    pathNodes: [[100, 0], [100, 83], [92, 100], [13, 100], [0, 85], [0, 45]] },
  carPart('rect', 106, 149, 8, 2, '#ffe76b'),
  carPart('ellipse', 79, 139, 6, 6, '#ffd400'),
  carPath(36, 149, 12, 13, '#fff7dd', [[0, 100], [22, 42], [67, 0], [100, 12], [72, 72], [30, 100]]),
  carPart('ellipse', 164, 146, 5, 12, '#e95c58'),
  ...[49, 135].flatMap(x => [
    carPart('ellipse', x, 161, 29, 29, '#283039'),
    carPart('ellipse', x + 6, 167, 17, 17, '#e2e7ec'),
    carPart('ellipse', x + 12, 173, 5, 5, '#76828d')
  ])
] };

function figureEllipse(x, y, width, height, fill, color = '#3a271f') {
  return drawingPart('ellipse', 55 + x * 0.4, 48 + y * 0.4, width * 0.4, height * 0.4, fill, 0, color);
}

function figurePath(fill, nodes, closed = true, color = '#3a271f') {
  const xs = nodes.flatMap(node => node.filter((_, index) => index % 2 === 0));
  const ys = nodes.flatMap(node => node.filter((_, index) => index % 2 === 1));
  const x = Math.min(...xs), y = Math.min(...ys);
  const width = Math.max(3, Math.max(...xs) - x), height = Math.max(3, Math.max(...ys) - y);
  return { ...drawingPart('freeform', 55 + x * 0.4, 48 + y * 0.4, width * 0.4, height * 0.4, fill, 0, color),
    pathClosed: closed, pathNodes: nodes.map(node => node.map((value, index) =>
      Number(((index % 2 ? (value - y) / height : (value - x) / width) * 100).toFixed(3)))) };
}

function mirrorFigureNode(node) {
  return node.map((value, index) => index % 2 ? value : 256 - value);
}

const skin = '#f3b77f';
const sleeveNodes = [[92, 178], [79, 197], [67, 230], [48, 204], [32, 217],
  [63, 269, 53, 267, 73, 271], [78, 258], [106, 202]];
const handNodes = [[47, 205, 48, 199, 40, 211], [33, 217], [14, 211, 20, 214, 8, 205],
  [4, 201], [19, 201], [5, 194], [22, 195], [14, 188], [27, 194], [24, 183], [37, 191]];
const exampleFigure = { shapes: [
  figurePath('#774020', [[88, 424], [112, 426], [115, 442], [94, 455, 106, 455, 85, 456],
    [75, 452, 74, 456, 68, 447]]),
  figurePath('#774020', [[143, 426], [166, 425], [182, 447], [179, 455], [151, 452, 160, 456, 143, 448]]),
  figurePath('#666162', [[91, 276], [166, 276], [171, 431], [143, 433], [129, 318], [114, 432], [87, 431]]),
  figurePath(skin, handNodes),
  figurePath(skin, handNodes.map(mirrorFigureNode)),
  figurePath('#776c6b', sleeveNodes),
  figurePath('#776c6b', sleeveNodes.map(mirrorFigureNode)),
  figurePath('#776c6b', [[92, 179], [111, 166], [146, 166], [168, 181], [165, 285],
    [128, 297, 151, 297, 106, 297], [89, 286]]),
  figurePath('#eaa66e', [[99, 174], [105, 153], [147, 153], [155, 174], [128, 202]]),
  figurePath('#774122', [[62, 108], [57, 48, 54, 72, 58, 36], [78, 30], [132, 17], [182, 25],
    [198, 56, 199, 42, 199, 77], [193, 111]]),
  figureEllipse(53, 94, 23, 38, skin),
  figureEllipse(179, 94, 23, 38, skin),
  figurePath(skin, [[74, 56], [103, 38], [153, 43], [180, 59], [182, 111],
    [170, 143, 175, 133, 160, 155], [130, 170, 151, 166, 112, 171],
    [89, 151, 103, 165, 80, 146], [73, 117]]),
  figurePath('#7e482c', [[75, 48], [79, 28, 73, 34, 86, 8], [134, 5, 110, 4, 153, 3],
    [191, 17, 179, 17, 189, 24], [170, 43, 181, 32, 156, 53],
    [120, 53, 145, 57, 99, 53]]),
  figurePath('#623924', [[82, 82], [97, 70, 87, 73, 112, 67], [113, 79], [98, 79], [83, 85]]),
  figurePath('#623924', [[141, 80], [150, 70, 141, 73, 164, 69], [174, 83], [156, 79]]),
  figureEllipse(83, 88, 32, 41, '#fff8ec'),
  figureEllipse(141, 88, 32, 41, '#fff8ec'),
  figureEllipse(90, 94, 21, 33, '#303742'),
  figureEllipse(147, 94, 21, 33, '#303742'),
  figureEllipse(95, 98, 8, 10, '#ffffff', '#ffffff'),
  figureEllipse(152, 98, 8, 10, '#ffffff', '#ffffff'),
  figurePath(null, [[127, 122], [121, 127, 121, 123, 121, 131], [127, 132]], false, '#975838'),
  figurePath(null, [[113, 146], [124, 146, 119, 144, 130, 146], [137, 150]], false, '#71432e')
] };

const ink = '#252525';
const sketch = nodes => figurePath(null, nodes, false, ink);
const umbrellaSketch = { shapes: [
  ...[[18, 14, 7, 42], [64, 10, 48, 47], [104, 7, 91, 40], [155, 12, 144, 43],
    [195, 13, 184, 45], [236, 26, 221, 64]].map(([x, y, endX, endY]) => sketch([[x, y], [endX, endY]])),
  sketch([[116, 65], [116, 198], [119, 213, 118, 212, 125, 213], [126, 205]]),
  figurePath('#ffffff', [[25, 132, 28, 121, 34, 111],
    [116, 65, 81, 67, 151, 66],
    [208, 132, 197, 103, 205, 132],
    [178, 132, 192, 126, 166, 126],
    [147, 133, 158, 127, 135, 127],
    [116, 133, 128, 128, 105, 127],
    [85, 133, 96, 127, 74, 126],
    [54, 132, 66, 126, 44, 125]], true, ink),
  ...[
    [[116, 65, 116, 65, 87, 76], [54, 132, 64, 103, 54, 132]],
    [[116, 65, 116, 65, 99, 82], [85, 133, 90, 105, 85, 133]],
    [[116, 65], [116, 133]],
    [[116, 65, 116, 65, 134, 83], [147, 133, 143, 105, 147, 133]],
    [[116, 65, 116, 65, 149, 76], [178, 132, 168, 102, 178, 132]]
  ].map(sketch),
  figureEllipse(42, 142, 63, 63, '#ffffff', ink),
  figureEllipse(60, 164, 6, 8, ink, ink),
  figureEllipse(73, 164, 6, 8, ink, ink),
  sketch([[58, 158], [65, 155]]),
  sketch([[72, 155], [80, 158]]),
  sketch([[56, 187], [70, 185, 63, 184, 78, 185], [91, 189]]),
  sketch([[73, 205], [72, 317]]),
  sketch([[72, 317], [67, 404], [56, 408]]),
  sketch([[72, 317], [77, 404], [87, 408]]),
  sketch([[73, 214], [63, 274], [61, 328], [62, 341]]),
  sketch([[73, 214], [97, 257, 88, 247, 106, 250], [115, 201, 111, 226, 115, 201]])
] };

function portraitStroke(points, stroke = 0.5, originX = 47, originY = 65, scale = 0.52) {
  const x = Math.min(...points.map(point => point[0]));
  const y = Math.min(...points.map(point => point[1]));
  const width = Math.max(3, Math.max(...points.map(point => point[0])) - x);
  const height = Math.max(3, Math.max(...points.map(point => point[1])) - y);
  return { ...drawingPart('freehand', originX + x * scale, originY + y * scale, width * scale, height * scale, null, 0, '#181818'),
    stroke, strokePoints: points.map(([px, py]) => [
      Number(((px - x) / width * 100).toFixed(2)), Number(((py - y) / height * 100).toFixed(2))
    ]) };
}

const faceInk = [
  [[64, 106], [70, 141], [79, 162], [97, 180], [115, 193], [130, 195], [146, 182], [158, 162], [169, 134], [167, 107]],
  [[64, 108], [62, 95], [70, 84], [88, 82], [110, 75], [126, 62], [146, 65], [160, 82], [167, 108]],
  [[61, 110], [51, 108], [43, 98], [39, 86], [24, 80], [25, 68], [31, 57], [44, 49], [55, 33], [76, 20], [104, 13],
    [130, 16], [151, 28], [163, 46], [170, 53], [187, 56], [197, 68], [202, 86], [198, 104], [191, 117],
    [193, 128], [182, 149], [172, 158], [157, 162]],
  [[39, 85], [23, 91], [18, 106], [23, 116], [19, 129], [28, 143], [37, 145], [43, 158], [57, 167], [70, 169], [80, 161]],
  [[71, 118], [81, 109], [94, 110], [104, 118], [95, 122], [82, 122], [71, 118]],
  [[127, 117], [137, 108], [150, 108], [159, 114], [150, 120], [138, 121], [127, 117]],
  [[71, 100], [81, 94], [93, 93], [105, 100]],
  [[128, 98], [138, 92], [148, 92], [157, 96]],
  [[108, 116], [116, 128], [116, 147]],
  [[111, 150], [116, 154], [121, 152], [126, 147]],
  [[94, 159], [107, 157], [118, 160], [129, 158], [143, 156], [136, 169], [124, 177], [111, 175], [101, 169], [94, 159]],
  [[100, 162], [110, 167], [124, 168], [137, 160]],
  [[86, 112], [83, 116], [85, 121], [91, 122], [94, 118], [92, 113], [86, 112]],
  [[142, 110], [139, 114], [140, 119], [147, 120], [151, 115], [148, 110], [142, 110]]
];
const hairInk = [
  [[31, 72], [44, 58], [60, 53], [75, 58], [78, 70], [70, 80], [51, 79], [42, 70]],
  [[36, 76], [51, 85], [70, 85], [82, 74], [82, 63]],
  [[38, 81], [49, 90], [68, 92], [83, 85]],
  [[52, 48], [68, 34], [91, 28], [110, 30], [132, 38], [134, 54], [122, 64], [103, 70], [86, 68]],
  [[55, 54], [69, 42], [86, 39], [108, 42], [122, 48], [119, 57], [105, 63], [86, 62]],
  [[64, 48], [76, 48], [88, 53], [99, 55], [108, 52]],
  [[70, 29], [91, 21], [115, 23], [140, 32], [152, 44], [152, 58]],
  [[129, 22], [148, 31], [160, 48], [160, 65], [153, 78]],
  [[143, 40], [145, 54], [138, 68], [127, 75], [100, 79]],
  [[153, 53], [155, 68], [147, 80], [128, 84], [108, 84]],
  [[172, 58], [181, 64], [184, 75], [181, 87], [174, 96], [176, 108], [185, 106], [193, 92]],
  [[180, 59], [190, 70], [191, 86], [186, 98], [181, 103]],
  [[171, 67], [176, 78], [172, 91], [170, 102]],
  [[180, 116], [186, 111], [188, 120], [184, 133], [176, 143], [166, 148]],
  [[180, 126], [178, 136], [169, 141]],
  [[177, 144], [172, 152], [163, 155]],
  [[29, 98], [39, 105], [52, 104], [61, 100]],
  [[25, 107], [33, 115], [48, 116], [57, 109]],
  [[28, 118], [39, 122], [50, 121], [61, 116]],
  [[25, 128], [37, 136], [48, 135], [59, 128]],
  [[33, 139], [45, 145], [58, 140], [64, 137]],
  [[42, 148], [52, 153], [66, 149]],
  [[48, 156], [59, 160], [73, 156]]
];
const fineInk = [
  [[25, 103], [33, 110], [45, 113]], [[46, 82], [56, 87], [69, 85]],
  [[59, 34], [72, 26], [90, 22]], [[76, 40], [91, 36], [109, 39]], [[80, 44], [97, 45], [111, 49]],
  [[143, 78], [134, 84], [112, 87]], [[163, 71], [162, 81], [155, 88]],
  [[184, 68], [192, 79], [190, 90]], [[175, 112], [181, 116], [185, 112]],
  [[165, 151], [159, 155]], [[51, 151], [62, 153]], [[59, 161], [71, 162]],
  [[78, 112], [73, 109]], [[75, 114], [69, 112]], [[152, 110], [158, 105]], [[156, 112], [162, 108]],
  [[74, 101], [85, 97], [96, 97], [103, 101]], [[131, 98], [140, 95], [149, 95], [156, 98]],
  [[87, 115], [89, 114], [91, 117], [89, 120], [86, 118], [87, 115]],
  [[142, 113], [145, 112], [148, 115], [146, 118], [142, 117], [142, 113]],
  [[110, 151], [106, 154]], [[122, 153], [125, 154]], [[115, 181], [122, 182], [130, 179]],
  [[101, 165], [108, 172], [120, 174], [129, 170]], [[94, 156], [92, 159], [94, 162]]
];
const examplePortrait = { shapes: [
  ...faceInk.map((points, index) => portraitStroke(points, index < 4 ? 1 : 0.7)),
  ...hairInk.map(points => portraitStroke(points, 1)),
  ...fineInk.map(points => portraitStroke(points, 0.35))
] };

function hedgehogPath(fill, nodes, closed = true, color = fill ?? '#3f281c', stroke = 0.35) {
  return { ...figurePath(fill, nodes, closed, color), stroke };
}

const hedgehogSpines = [
  [[19, 110], [29, 100], [48, 96]], [[27, 98], [39, 86], [58, 84]],
  [[36, 86], [52, 73], [70, 72]], [[45, 73], [63, 64], [80, 63]],
  [[57, 61], [77, 54], [96, 55]], [[73, 52], [93, 49], [111, 54]],
  [[92, 48], [112, 52], [124, 61]], [[111, 48], [132, 57], [143, 69]],
  [[130, 50], [148, 59], [156, 72]], [[145, 54], [160, 63], [168, 74]],
  [[18, 123], [34, 111], [56, 106]], [[28, 132], [48, 120], [71, 116]],
  [[38, 137], [60, 127], [85, 118]], [[45, 118], [62, 104], [86, 97]],
  [[54, 100], [71, 88], [96, 86]], [[67, 82], [85, 72], [110, 73]],
  [[86, 64], [108, 65], [128, 77]], [[108, 64], [130, 72], [141, 86]],
  [[56, 132], [82, 122], [101, 111]], [[72, 117], [96, 109], [112, 96]],
  [[84, 98], [105, 92], [117, 86]], [[101, 78], [117, 78], [132, 86]],
  [[64, 136], [85, 128], [104, 119]], [[84, 126], [105, 120], [119, 108]],
  [[104, 116], [120, 110], [129, 97]], [[119, 103], [130, 96], [139, 90]]
];

const hedgehogExample = { shapes: [
  figureEllipse(9, 163, 183, 15, '#e3cbb3', '#e3cbb3'),
  hedgehogPath('#bf8b62', [[48, 144], [65, 144], [60, 158], [67, 166, 68, 160, 61, 171],
    [48, 168], [43, 160]]),
  hedgehogPath('#bf8b62', [[73, 148], [88, 147], [84, 159], [90, 167], [77, 170], [70, 162]]),
  hedgehogPath('#bf8b62', [[116, 145], [132, 146], [128, 159], [137, 167], [125, 170], [115, 163]]),
  hedgehogPath('#bf8b62', [[143, 143], [161, 142], [156, 156], [164, 166], [155, 171], [145, 163]]),
  hedgehogPath('#edcaa0', [[32, 127], [50, 94], [104, 67], [151, 59], [175, 68, 167, 57, 183, 79],
    [190, 94], [211, 105], [199, 116, 206, 112, 186, 120], [177, 130], [161, 149],
    [122, 158, 143, 157, 97, 159], [70, 155], [42, 149, 49, 155, 30, 144]]),
  hedgehogPath('#69402c', [[18, 138], [12, 133], [20, 120], [12, 122], [26, 105], [19, 106], [32, 93], [26, 92],
    [42, 79], [34, 77], [53, 65], [46, 61], [66, 54], [60, 48], [83, 46], [80, 40],
    [101, 43], [100, 37], [119, 43], [122, 37], [136, 45], [139, 39], [149, 49], [157, 44],
    [164, 54], [174, 48], [179, 61], [185, 57], [181, 73], [150, 77], [115, 116], [56, 145]]),
  ...hedgehogSpines.map((points, index) => {
    const stroke = portraitStroke(points, index % 4 === 0 ? 0.7 : 0.5, 55, 48, 0.4);
    return { ...stroke,
      color: ['#47281d', '#a16b4b', '#553021', '#875439'][index % 4] };
  }),
  figureEllipse(131, 77, 25, 24, '#d39c71', '#8e593e'),
  figureEllipse(137, 82, 13, 14, '#e9b88e', '#e9b88e'),
  hedgehogPath('#cf9469', [[159, 111], [168, 91], [179, 89], [190, 99], [208, 104],
    [197, 115], [181, 115], [171, 118]]),
  figureEllipse(173, 95, 10, 12, '#2d211b', '#2d211b'),
  figureEllipse(174, 96, 3.5, 3.5, '#fff3df', '#fff3df'),
  figureEllipse(205, 101, 11, 10, '#30231d', '#30231d'),
  figureEllipse(207, 102, 3.5, 3.5, '#fff3df', '#fff3df'),
  hedgehogPath(null, [[180, 110], [185, 113, 183, 113, 188, 114], [191, 111]], false)
] };

const pandaBlack = '#292a2c';
const pandaIvory = '#f9f8f6';
const pandaGreen = '#467e48';
const pandaOutline = '#202125';
const pandaPink = '#f29ca5';
const pandaOval = (x, y, width, height, fill, color = pandaOutline) => figureEllipse(x, y, width, height, fill, color);
const pandaPath = (fill, nodes, closed = true, color = pandaOutline) => figurePath(fill, nodes, closed, color);

function pandaEye(x, y) {
  return [
    pandaOval(x, y, 22, 23, '#fafbfd'),
    pandaOval(x + 2.8, y + 3, 16, 17, '#6dadd3'),
    pandaOval(x + 5.7, y + 5.2, 10.2, 12.5, '#14191f'),
    pandaOval(x + 7, y + 6.5, 4, 4.5, '#ffffff', '#ffffff'),
    pandaOval(x + 13, y + 14, 2.8, 3.2, '#c6e4f2', '#c6e4f2')
  ];
}

const pandaExample = { shapes: [
  pandaOval(26, 223, 212, 16, '#ebebed', '#ebebed'),
  pandaOval(44, 113, 162, 119, pandaBlack),
  pandaOval(66, 131, 127, 100, '#d6d5d4'),
  pandaOval(74, 133, 100, 91, pandaIvory, pandaIvory),
  pandaOval(7, 180, 51, 61, pandaBlack),
  pandaOval(191, 180, 53, 61, pandaBlack),
  pandaOval(18, 203, 28, 29, '#d99888'),
  pandaOval(202, 202, 29, 30, '#d99888'),
  ...[[13, 190], [25, 186], [37, 189], [202, 189], [215, 187], [227, 191]]
    .map(([x, y]) => pandaOval(x, y, 7, 9, '#f2b5a3')),
  pandaPath(pandaGreen, [[62, 202], [211, 96], [215, 101], [66, 209]], true, '#24472a'),
  pandaPath('#5e9e54', [[209, 98], [207, 84], [211, 68], [216, 75], [214, 88]], true, '#24472a'),
  pandaPath('#589b4c', [[213, 98], [222, 75], [234, 63], [230, 82], [220, 94]], true, '#24472a'),
  pandaPath('#5e9e54', [[215, 100], [234, 89], [253, 87], [242, 98], [227, 103]], true, '#24472a'),
  pandaPath('#76b45e', [[214, 103], [232, 102], [249, 108], [236, 112], [220, 108]], true, '#24472a'),
  pandaPath(pandaBlack, [[65, 123], [51, 142], [48, 158, 47, 150, 47, 177], [68, 196, 59, 195, 91, 207],
    [98, 182], [82, 166], [75, 141]], true),
  pandaPath(pandaBlack, [[177, 115], [187, 111], [204, 115], [215, 132, 212, 124, 219, 148],
    [210, 170], [194, 179], [174, 167], [163, 147]], true),
  pandaOval(36, 16, 51, 51, pandaBlack),
  pandaOval(145, 15, 51, 51, pandaBlack),
  pandaOval(49, 26, 30, 31, '#44454a'),
  pandaOval(151, 26, 31, 31, '#44454a'),
  pandaPath('#d6d6d7', [[53, 46], [75, 26], [113, 18], [126, 14], [123, 21], [153, 26],
    [179, 47], [191, 78], [189, 105, 192, 94, 185, 125], [159, 138, 179, 132, 140, 143],
    [115, 145], [74, 137], [49, 119], [43, 102], [45, 80]], true),
  pandaPath(pandaIvory, [[54, 46], [76, 26], [113, 18], [120, 12], [118, 20], [128, 15], [126, 22],
    [153, 26], [177, 46], [187, 80], [185, 103], [166, 125], [142, 135], [112, 137],
    [77, 132], [54, 117], [46, 99], [46, 80]], true),
  pandaPath(pandaBlack, [[64, 65], [81, 53, 71, 56, 95, 51], [106, 65], [108, 80],
    [99, 97], [82, 106], [65, 101], [58, 88]], true),
  pandaPath(pandaBlack, [[125, 64], [142, 53, 131, 53, 153, 53], [166, 65], [174, 85],
    [169, 99], [154, 104], [136, 96], [124, 82]], true),
  ...pandaEye(80, 68),
  ...pandaEye(132, 68),
  pandaOval(54, 99, 23, 12, pandaPink, pandaPink),
  pandaOval(162, 99, 24, 12, pandaPink, pandaPink),
  pandaPath('#312427', [[103, 106], [116, 113], [132, 106], [127, 121], [117, 129],
    [107, 124]], true),
  pandaPath('#e88991', [[108, 119], [117, 117], [126, 119], [122, 125], [115, 127]], true, '#e88991'),
  pandaOval(105, 94, 23, 11, pandaBlack),
  pandaOval(109, 96, 7, 3, '#747579', '#747579'),
  pandaPath(null, [[116, 104], [116, 110], [107, 113], [99, 107]], false),
  pandaPath(null, [[116, 110], [124, 113], [134, 106]], false)
] };

const penguinGray = '#555858';
const penguinOutline = '#323636';
const penguinCream = '#fffefa';
const penguinOrange = '#ffb34e';
const penguinOval = (x, y, width, height, fill, color = penguinOutline) => figureEllipse(x, y, width, height, fill, color);
const penguinPath = (fill, nodes, closed = true, color = penguinOutline) => figurePath(fill, nodes, closed, color);

const penguinExample = { shapes: [
  penguinPath(penguinGray, [[49, 88], [39, 91], [26, 107], [16, 124], [11, 140, 10, 134, 10, 148],
    [16, 146], [28, 137], [42, 119], [56, 97]]),
  penguinPath(penguinGray, [[100, 89], [113, 78], [125, 61], [138, 50, 134, 51, 144, 48], [146, 60],
    [142, 76], [134, 89], [122, 102], [109, 109], [101, 103]]),
  penguinPath(penguinOrange, [[48, 163], [38, 167], [30, 173], [29, 178], [35, 179], [39, 177], [39, 182],
    [44, 184], [50, 180], [53, 185], [59, 182], [64, 174], [62, 166]]),
  penguinPath(penguinOrange, [[93, 164], [101, 162], [113, 166], [123, 170], [128, 175], [126, 179],
    [120, 180], [116, 178], [119, 182], [114, 185], [108, 182], [104, 183], [97, 181], [93, 175]]),
  penguinPath(penguinGray, [[58, 16], [53, 13], [59, 11], [58, 5], [63, 5], [72, 13], [89, 15], [102, 24],
    [110, 39], [116, 54], [115, 68], [109, 79], [107, 89], [116, 107], [123, 128], [124, 144],
    [119, 158], [106, 168], [83, 172], [57, 169], [43, 163], [33, 150], [31, 136], [35, 119],
    [44, 101], [47, 90], [36, 84], [29, 75], [27, 57], [30, 39], [41, 25]]),
  penguinPath(penguinCream, [[52, 89], [42, 83], [35, 73], [34, 60], [36, 48], [44, 37],
    [54, 35, 49, 35, 63, 36], [64, 44], [70, 56], [74, 47], [76, 35],
    [85, 29, 80, 29, 95, 29], [98, 36], [103, 45], [108, 58], [108, 68], [103, 79],
    [96, 85], [100, 96], [108, 111], [113, 130], [114, 143], [110, 156],
    [99, 165], [83, 169], [65, 169], [53, 164], [45, 154], [41, 141],
    [41, 131], [44, 113], [48, 99]], true, '#f4f3ef'),
  penguinOval(46, 52, 10, 14, '#343839'),
  penguinOval(84, 46, 10, 14, '#343839'),
  penguinOval(48, 54, 3.8, 4.3, '#ffffff', '#ffffff'),
  penguinOval(86, 48, 3.8, 4.4, '#ffffff', '#ffffff'),
  penguinPath(null, [[44, 47], [47, 44], [51, 44]], false),
  penguinPath(null, [[85, 38], [88, 37], [92, 40]], false),
  penguinOval(39, 68, 13, 9.5, '#f5b5bc', '#f5b5bc'),
  penguinOval(94, 59, 13, 9.5, '#f5b5bc', '#f5b5bc'),
  penguinPath('#ffb34e', [[60, 65], [65, 58], [73, 55], [81, 57], [87, 62], [83, 70],
    [79, 76], [74, 80], [69, 76], [64, 69]]),
  penguinPath('#6a3931', [[62, 66], [70, 64], [80, 63], [86, 62], [82, 70], [76, 75], [71, 74]]),
  penguinPath('#eb8a88', [[70, 71], [75, 69], [81, 69], [78, 74], [74, 76]], true, '#b75c61'),
  penguinPath('#ffd984', [[61, 65], [68, 59], [74, 57], [81, 58], [86, 62],
    [77, 65], [68, 67]], true, '#a76a34')
] };

const gnomeRed = '#e74649';
const gnomeInk = '#484947';
const gnomeIvory = '#faf4e9';
const gnomePath = (fill, nodes, closed = true, color = gnomeInk) => figurePath(fill, nodes, closed, color);
const gnomeOval = (x, y, width, height, fill, color = gnomeInk) => figureEllipse(x, y, width, height, fill, color);
const gnomeHat = [
  gnomePath(gnomeRed, [[14, 101], [19, 85], [25, 74], [24, 70], [31, 55], [33, 44],
    [39, 32], [49, 18], [56, 11, 51, 14, 62, 8], [67, 15], [72, 32], [65, 36], [61, 26], [57, 34],
    [61, 55], [67, 74], [66, 90], [56, 93], [39, 94], [23, 100]]),
  gnomePath('#b63236', [[24, 91], [29, 80], [25, 93]], true, '#b63236'),
  gnomePath('#b63236', [[39, 48], [45, 37], [42, 48]], true, '#b63236')
];

const gnomeBody = [
  gnomeOval(14, 176, 31, 16, '#414646'),
  gnomeOval(48, 176, 36, 16, '#414646'),
  gnomePath(gnomeRed, [[28, 122], [63, 117], [73, 139], [77, 165], [66, 177], [47, 180], [26, 176], [20, 162], [22, 141]]),
  gnomePath('#bd3338', [[22, 154], [31, 157], [35, 169], [47, 174], [62, 172], [75, 166],
    [67, 177], [48, 180], [26, 176], [21, 166]]),
  gnomePath(gnomeIvory, [[22, 93], [39, 84], [54, 83], [73, 94], [77, 109], [71, 123], [63, 128], [61, 138],
    [53, 142], [48, 136], [44, 142], [37, 135], [33, 138], [28, 131], [25, 132], [22, 123], [16, 120],
    [14, 110], [18, 105]]),
  ...gnomeHat,
  gnomeOval(66, 29, 14, 14, gnomeIvory),
  gnomeOval(39, 87, 19, 15, '#efb993'),
  gnomePath(null, [[23, 112], [24, 122], [30, 128]], false, '#777770'),
  gnomePath(null, [[39, 122], [43, 134], [48, 137]], false, '#777770'),
  gnomePath(null, [[60, 110], [62, 119], [59, 126]], false, '#777770')
];

const gnomeCandy = [
  gnomePath(gnomeIvory, [[43, 178], [58, 135], [68, 96], [75, 70], [86, 59, 81, 60, 91, 56], [99, 60, 96, 57, 104, 63],
    [108, 73], [107, 86], [101, 96, 106, 92, 96, 99], [92, 92], [95, 78], [91, 73], [86, 79],
    [81, 99], [71, 139], [58, 183], [50, 191, 55, 188, 45, 191], [42, 186]]),
  gnomePath(gnomeRed, [[46, 171], [56, 180], [54, 187], [49, 190], [44, 186], [43, 181]], true, gnomeRed),
  gnomePath(gnomeRed, [[53, 150], [64, 158], [61, 167], [49, 159]], true, gnomeRed),
  gnomePath(gnomeRed, [[59, 130], [70, 139], [67, 148], [56, 140]], true, gnomeRed),
  gnomePath(gnomeRed, [[65, 108], [76, 118], [73, 127], [62, 119]], true, gnomeRed),
  gnomePath(gnomeRed, [[71, 88], [82, 96], [79, 106], [68, 98]], true, gnomeRed),
  gnomePath(gnomeRed, [[75, 71], [82, 62], [91, 72], [87, 76], [84, 82]], true, gnomeRed),
  gnomePath(gnomeRed, [[97, 60], [103, 65], [107, 72], [97, 77], [94, 72]], true, gnomeRed),
  gnomePath(gnomeRed, [[94, 86], [106, 83], [104, 91], [99, 96], [94, 94]], true, gnomeRed)
];

const gnomeHatColors = {
  rot: gnomeRed, grün: '#408d4e', hellgrün: '#85b84e', dunkelgrün: '#2d6340',
  blau: '#467dc5', hellblau: '#72b6e4', dunkelblau: '#254c82', türkis: '#36a8a2',
  gelb: '#ebc64c', orange: '#e4903c', rosa: '#db8eac', pink: '#d94f90', lila: '#8b64ba',
  violett: '#7c57a5', braun: '#9b6244', grau: '#888d90', weiß: '#faf4e9', schwarz: '#303133'
};
const gnomeHatClause = new RegExp(
  '\\s+(?:und\\s+)?(?:mit\\s+|und\\s+)(?:einer\\s+)?(' + Object.keys(gnomeHatColors).join('|') +
  '|#[0-9a-f]{6})(?:er|en|e|em|es)?\\s+(?:zipfelmütze|mütze|hut)\\b', 'i');

function gnomeExample(withCandy, hatColor) {
  const arms = withCandy ? [
    gnomePath(gnomeRed, [[27, 119], [37, 125], [52, 141], [46, 149], [32, 146], [20, 137], [19, 130]]),
    gnomePath(gnomeRed, [[67, 117], [79, 122], [85, 131], [79, 141], [70, 139], [61, 129]]),
    gnomeOval(38, 133, 18, 17, '#888c88'),
    gnomeOval(56, 109, 18, 18, '#888c88')
  ] : [
    gnomePath(gnomeRed, [[24, 119], [35, 123], [35, 135], [27, 150], [18, 145], [18, 131]]),
    gnomePath(gnomeRed, [[67, 118], [76, 123], [81, 135], [76, 151], [67, 146], [62, 132]]),
    gnomeOval(17, 143, 13, 14, '#888c88'),
    gnomeOval(67, 143, 13, 14, '#888c88')
  ];
  const shadow = hatColor && '#' + hatColor.slice(1).match(/../g)
    .map(channel => Math.round(parseInt(channel, 16) * 0.78).toString(16).padStart(2, '0')).join('');
  const body = hatColor && hatColor !== gnomeRed ? gnomeBody.map(shape => {
    const hatPart = gnomeHat.indexOf(shape);
    if (hatPart === 0) return { ...shape, fill: hatColor };
    if (hatPart > 0) return { ...shape, fill: shadow, color: shadow };
    return shape;
  }) : gnomeBody;
  return { shapes: [...body, ...(withCandy ? gnomeCandy : []), ...arms] };
}

const shipInk = '#19272b';
function shipPath(fill, points, closed = true) {
  const xs = points.flatMap(point => point.filter((_, index) => index % 2 === 0));
  const ys = points.flatMap(point => point.filter((_, index) => index % 2 === 1));
  const x = Math.min(...xs), y = Math.min(...ys);
  const width = Math.max(2, Math.max(...xs) - x), height = Math.max(2, Math.max(...ys) - y);
  return {
    ...drawingPart('freeform', 43 + x / 2, 85 + y / 2, width / 2, height / 2, fill, 0, shipInk),
    stroke: 0.5, pathClosed: closed,
    pathNodes: points.map(point => point.map((value, index) =>
      index % 2 === 0 ? 100 * (value - x) / width : 100 * (value - y) / height))
  };
}
const shipPart = (shape, x, y, w, h, fill) =>
  ({ ...drawingPart(shape, 43 + x / 2, 85 + y / 2, w / 2, h / 2, fill, 0, shipInk), stroke: 0.5 });
const exampleShip = { shapes: [
  shipPath('#f6c650', [[54, 25], [58, 24], [73, 72], [69, 73]]),
  shipPath('#e04435', [[56, 23], [61, 40], [48, 47, 53, 47, 43, 46], [34, 45], [38, 39], [30, 34], [47, 32, 39, 31, 51, 31]]),
  shipPath('#cb3a2a', [[36, 67], [77, 51], [106, 55], [104, 85], [43, 99]]),
  shipPart('ellipse', 109, 10, 14, 14, '#ffe279'),
  shipPath('#66b9dd', [[111, 22], [119, 22], [126, 87], [110, 87]]),
  shipPart('rect', 107, 35, 18, 6, '#d7e8eb'),
  shipPath('#f3af38', [[37, 97], [92, 82], [102, 150], [47, 172]]),
  shipPath('#f3edda', [[90, 83], [165, 84], [158, 136], [95, 155]]),
  shipPath('#dd4d37', [[34, 92], [83, 77, 65, 80, 110, 73], [166, 78], [170, 88], [91, 87, 120, 84, 68, 89], [36, 105]]),
  shipPart('rect', 49, 106, 9, 15, '#368dc9'),
  shipPart('rect', 67, 101, 9, 16, '#368dc9'),
  ...[98, 121, 145].map(x => shipPart('rect', x, 95, 13, 19, '#368dc9')),
  shipPart('ellipse', 116, 121, 26, 34, '#287a9b'),
  shipPath(null, [[10, 140], [66, 136]], false),
  ...[16, 39, 62].map(x => shipPath(null, [[x, 140], [x + 3, 165]], false)),
  shipPath('#dc4632', [[8, 160], [51, 161], [132, 127], [218, 96], [241, 111],
    [228, 166], [201, 226], [113, 236, 150, 236, 64, 236], [37, 225, 49, 232, 24, 215], [12, 184]]),
  shipPath('#59a7bd', [[9, 161], [52, 162], [134, 128], [218, 96], [241, 111],
    [228, 158], [213, 184], [128, 207, 159, 200, 92, 214], [28, 211], [14, 185]]),
  shipPath('#f5f2e7', [[9, 161], [53, 161, 33, 166, 86, 155], [132, 128], [218, 96], [241, 111],
    [235, 143], [215, 130], [128, 162], [56, 176, 86, 173, 36, 180], [12, 176]]),
  shipPath(null, [[42, 222], [119, 222, 90, 227, 151, 218], [204, 202], [216, 207]], false),
  shipPath(null, [[218, 97], [215, 131], [204, 184], [187, 228]], false),
  ...[[41, 183, 15], [74, 181, 16], [110, 172, 20], [160, 155, 23]].flatMap(([x,y,d]) => [
    shipPart('ellipse', x, y, d, d, '#f2a64e'),
    shipPart('ellipse', x + d / 4, y + d / 4, d / 2, d / 2, '#fff3d4')
  ])
] };

const tractorGreen = '#187c30';
const tractorDark = '#10251a';
const tractorYellow = '#f9ea20';
const tractorPart = (shape, x, y, width, height, fill) =>
  ({ ...drawingPart(shape, x, y, width, height, fill, 0, tractorDark), stroke: 0.5 });
const tractorPath = (x, y, width, height, fill, pathNodes) =>
  ({ ...tractorPart('freeform', x, y, width, height, fill), pathClosed: true, pathNodes });

function tractorWheel(x, y, diameter) {
  const tread = Array.from({ length: 32 }, (_, index) => {
    const angle = index * Math.PI / 16;
    const radius = index % 2 === 0 ? 49 : 45;
    return [50 + radius * Math.cos(angle), 50 + radius * Math.sin(angle)];
  });
  return [
    tractorPath(x, y, diameter, diameter, '#151817', tread),
    tractorPart('ellipse', x + diameter * 0.21, y + diameter * 0.21,
      diameter * 0.58, diameter * 0.58, tractorYellow),
    tractorPart('ellipse', x + diameter * 0.42, y + diameter * 0.42,
      diameter * 0.16, diameter * 0.16, '#ae9f1d')
  ];
}

const exampleTractor = { shapes: [
  tractorPart('rect', 50, 124, 99, 14, '#24472a'),
  tractorPart('rect', 45, 99, 8, 8, '#d74d35'),
  tractorPath(58, 76, 46, 44, '#82bdc4', [[8, 0], [100, 0], [100, 100], [0, 100]]),
  tractorPath(70, 77, 29, 42, '#54848c', [[0, 0], [6, 0], [6, 100], [0, 100]]),
  tractorPath(89, 90, 12, 19, '#3f727a', [[60, 0], [78, 4], [53, 35], [100, 71], [100, 100], [41, 47], [16, 63], [0, 53]]),
  tractorPath(55, 72, 53, 6, tractorGreen, [[0, 0], [100, 0], [94, 90], [4, 100]]),
  tractorPath(43, 99, 71, 34, tractorGreen, [[0, 26], [13, 7], [29, 0], [49, 5], [62, 24], [72, 49], [100, 49], [100, 100], [58, 100], [53, 70], [38, 41], [20, 33], [8, 51]]),
  tractorPath(103, 93, 49, 43, tractorGreen, [[0, 0], [58, 2], [85, 10], [100, 27], [100, 61], [81, 57], [62, 67], [45, 100], [5, 100]]),
  tractorPath(105, 95, 44, 8, tractorYellow, [[0, 5], [60, 12], [87, 42], [100, 86], [67, 55], [0, 48]]),
  tractorPath(144, 102, 9, 17, '#172820', [[0, 0], [72, 18], [100, 100], [15, 75]]),
  ...[116, 121, 126].map(x => tractorPath(x, 104, 4, 8, tractorDark, [[0, 0], [44, 0], [100, 100], [55, 100]])),
  tractorPath(105, 75, 10, 57, '#182023', [[0, 100], [0, 23], [12, 13], [50, 5], [100, 0], [100, 8], [63, 12], [42, 19], [42, 100]]),
  tractorPath(116, 112, 42, 27, '#218e3d', [[0, 94], [13, 47], [37, 15], [60, 0], [79, 6], [100, 40], [85, 54], [72, 31], [57, 25], [39, 39], [24, 67], [15, 100]]),
  ...tractorWheel(36, 105, 55),
  ...tractorWheel(119, 116, 44)
] };

const exampleFreeform = { shapes: [{
  ...drawingPart('freeform', 73, 110, 64, 46, '#68a953', 0, '#315a2b'),
  pathClosed: true,
  pathNodes: [[0, 76], [38, 18, 19, 38, 58, 0], [100, 0], [76, 65, 92, 43, 61, 93]]
}] };

function checkBeeDraft(draft) {
  const shapes = Array.isArray(draft?.shapes) ? draft.shapes : [];
  const bands = shapes.filter(shape => shape?.shape === 'curvedBand' && shape.width >= 24 &&
    shape.height > 0 && shape.width >= 3 * shape.height && typeof shape.fill === 'string');
  const body = shapes.find((shape, index) => {
    if (shape?.shape !== 'ellipse' || shape.width < 30 || shape.height < 30 ||
        typeof shape.fill !== 'string' || !/^#[0-9a-f]{6}$/i.test(shape.fill)) return false;
    const channels = shape.fill.slice(1).match(/../g).map(channel => parseInt(channel, 16));
    if (Math.max(...channels) > 85) return false;
    return bands.filter(stripe => shapes.indexOf(stripe) > index &&
      stripe.x >= shape.x - 1 && stripe.x + stripe.width <= shape.x + shape.width + 1 &&
      stripe.y >= shape.y && stripe.y + stripe.height <= shape.y + shape.height).length >= 2 &&
      shapes.some(tip => tip?.shape === 'triangle' && tip.y >= shape.y + shape.height - 15 &&
        tip.y <= shape.y + shape.height + 2 && tip.x + tip.width / 2 >= shape.x &&
        tip.x + tip.width / 2 <= shape.x + shape.width);
  });
  return body ? draft : { ...exampleBee, repaired: true };
}

async function askOllama(parameters, fetchLocal) {
  const model = 'qwen3:4b-instruct';
  let response;
  try {
    response = await fetchLocal('http://127.0.0.1:11434/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(240000),
      body: JSON.stringify({ model, stream: false, think: false, ...parameters })
    });
  } catch (error) {
    return [503, { error: error.name === 'TimeoutError' ? 'Die lokale KI braucht zu lange. Versuche eine einfachere Zeichnung.' :
      'Ollama ist nicht erreichbar. Starte die Ollama-App und versuche es erneut.' }];
  }
  if (response.status === 404) return [503, { error: 'Das Modell fehlt. Installiere es mit: ollama pull ' + model }];
  if (!response.ok) return [502, { error: 'Ollama konnte keinen Entwurf erstellen (HTTP ' + response.status + ').' }];
  return [200, await response.json()];
}

async function extractBoltMeasurements({ prompt }, fetchLocal = fetch) {
  if (typeof prompt !== 'string' || prompt.length > 2000 || !/\bbolzen\b/i.test(prompt)) {
    return [400, { error: 'Der Bolzenauftrag fehlt oder ist zu lang.' }];
  }
  const fields = ['width', 'height', 'webGap', 'webSpan'];
  const [code, result] = await askOllama({
    format: { type: 'object', additionalProperties: false, required: fields,
      properties: Object.fromEntries(fields.map(field => [field, { type: ['number', 'null'] }])) },
    messages: [
      { role: 'system', content: 'Lies nur ausdrücklich genannte Maße aus dem deutschen Zeichenauftrag. ' +
        'width = Gesamtlänge des Bolzens einschließlich Kopf, height = Außendurchmesser oder Kopfdurchmesser, ' +
        'webGap = Schaftdurchmesser, webSpan = axiale Dicke des Kopfs oder Steglänge. ' +
        'Zahlen ohne Einheit stehen für mm. Dezimalkomma als Dezimalpunkt ausgeben. ' +
        'Fehlende, mehrdeutige oder anders als in mm angegebene Maße sind null. Keine Werte schätzen, berechnen oder erfinden.' },
      { role: 'user', content: prompt }
    ],
    options: { temperature: 0, num_predict: 200 }
  }, fetchLocal);
  if (code !== 200) return [code, result];
  const missing = [422, { error: 'Ollama konnte die vier Bolzenmaße nicht eindeutig zuordnen. Gib Gesamtlänge, Kopf- und Schaftdurchmesser sowie Steglänge in mm an.' }];
  if (result.done !== true || result.done_reason === 'length') return missing;
  const numbers = new Set((prompt.match(/[-+]?\d+(?:[.,]\d+)?/g) ?? []).map(value => Number(value.replace(',', '.'))));
  try {
    const measures = JSON.parse(result.message?.content);
    if (!fields.every(field => Number.isFinite(measures?.[field]) && numbers.has(measures[field]))) return missing;
    return [200, Object.fromEntries(fields.map(field => [field, measures[field]]))];
  } catch {
    return missing;
  }
}

async function localDrawing(input, fetchDrawing, reference) {
  const tractor = /\b(?:traktoren?|traktor|trecker|ackerschlepper)\b/i.test(input);
  const ship = /\b(?:(?:motor|segel)?schiff(?:e|en)?|(?:motor|segel)?boot(?:e|en)?|dampfer|schlepper|frachter|fähre)\b/i.test(input);
  const car = /\b(?:autos?|pkw|personenkraftwagen|sportwagen|rennwagen|wagen|fahrzeug|limousine|cabrio|suv|oldtimer)\b/i.test(input);
  const bee = /\b(?:biene[n]?|bee[s]?)\b/i.test(input);
  const hedgehog = /\b(?:igel|hedgehog)\b/i.test(input);
  const panda = /\bpanda(?:bär)?\b/i.test(input);
  const penguin = /\b(?:pinguin(?:e|en)?|penguin(?:s)?)\b/i.test(input);
  const gnome = /\b(?:zwerg(?:en|e)?|wichtel(?:n)?|gnome)\b/i.test(input);
  const gnomeWithCandy = /\bmit\s+(?:(?:einer|der)\s+)?zuckerstange\b/i.test(input) &&
    !/\bohne\s+(?:(?:eine|die)\s+)?zuckerstange\b/i.test(input);
  const portrait = /\b(?:portr[äa]t|portrait|freihand(?:strich|linien)?|tusche(?:zeichnung)?)\b/i.test(input);
  const umbrella = /\b(?:regenschirm|umbrella)\b/i.test(input);
  const figure = /\b(?:comicfigur|figur|junge|cartoonfigur|mensch(?:en)?|person|mann|frau|mädchen|kind)\b/i.test(input);
  const freeform = /\b(?:freiform|freeform|b[ée]zier|pathNodes)\b/i.test(input);
  const plainHouse = /Zeichenauftrag:\s*(?:(?:bitte\s+)?(?:zeichne|erzeuge|erstelle|male)\s+)?(?:ein\s+)?haus[.!\s]*$/i.test(input);
  const finish = draft => {
    if (reference) return draft;
    if (bee) return checkBeeDraft(draft);
    if (plainHouse && (!Array.isArray(draft?.shapes) ||
        draft.shapes.filter(shape => shape?.shape === 'triangle').length < 2 ||
        draft.shapes.filter(shape => shape?.shape === 'square').length < 3 ||
        draft.shapes.filter(shape => shape?.shape === 'line').length < 6 ||
        draft.shapes.filter(shape => shape?.shape === 'ellipse').length < 3)) {
      return { ...exampleHouse, houseTemplate: true };
    }
    return draft;
  };
  const [code, result] = await askOllama({
    format: schema,
    messages: [
      { role: 'system', content: drawingInstructions + (car ?
        ' Zeichne das Fahrzeug als Seitenansicht, sofern der Auftrag keine andere Perspektive verlangt. Beim Pkw liegen zwei sichtbare Räder auf einer gemeinsamen Grundlinie. Fenster liegen im oberen Teil der Karosserie.' : '') },
      { role: 'user', content: reference ? 'Zeichne das Motiv: ' + reference.label :
        gnome ? 'Zeichne einen Zwerg mit roter Zipfelmütze und hellem Bart' +
        (gnomeWithCandy ? ', der eine rot-weiße Zuckerstange hält.' : ' ohne Zuckerstange.') :
        penguin ? 'Zeichne einen winkenden Pinguin mit dunklem Körper, weißem Bauch und orangefarbenen Füßen.' :
        panda ? 'Zeichne einen sitzenden Panda mit Bambus, dunklen Augenflecken und rosigen Wangen.' :
        hedgehog ? 'Zeichne einen freundlichen Igel im Profil mit braunen Stacheln und heller Schnauze.' :
        portrait ? 'Zeichne den Kopf einer Frau als Schwarz-Weiß-Porträt mit dunklen Wellen, Augen und Lippen aus Freihandstrichen.' :
        umbrella ? 'Zeichne eine einfache Strichfigur mit einem Regenschirm im Regen.' :
        figure ? 'Seite 210 × 297 mm. Zeichne eine Comicfigur mit braunen Haaren, grauer Kleidung und erhobenen Händen.' :
        freeform ? 'Seite 210 × 297 mm. Zeichne ein grünes Blatt als einzelne geschlossene Bézier-Freiform mit vier Knoten.' :
        bee ? 'Seite 210 × 297 mm. Zeichne eine freundliche Biene mit blauen Flügeln, schwarzen Streifen und Fühlern.' :
        tractor ? 'Zeichne einen grünen Traktor in Seitenansicht mit Kabine, Auspuff, großem Hinterrad und kleinerem Vorderrad mit gelben Felgen.' :
        ship ? 'Zeichne ein buntes Motorschiff schräg von vorne mit blau-rotem Rumpf, Bullaugen, Kabine, Reling und roter Flagge.' :
        car ? 'Zeichne einen gelben rundlichen Kleinwagen von der Seite, mit zwei Rädern und blauen Seitenfenstern.' :
        plainHouse ? 'Zeichne ein buntes Haus mit Spitzdach, Schornstein, Sprossenfenstern, Tür und Büschen.' :
        'Zeichne ein grünes Blatt als einzelne geschlossene Freiform.' },
      { role: 'assistant', content: JSON.stringify(reference ? { shapes: reference.shapes } :
        gnome ? gnomeExample(gnomeWithCandy) :
        penguin ? penguinExample :
        panda ? { shapes: pandaExample.shapes.filter((_, index) =>
        [1, 3, 4, 5, 14, 16, 17, 18, 19, 20, 21, 22, 26, 27, 28, 29, 30, 34, 35, 39, 40, 41, 43].includes(index)) } :
        hedgehog ? { shapes: [
        ...hedgehogExample.shapes.slice(0, 12), ...hedgehogExample.shapes.slice(-8)
      ] } : portrait ? { shapes: examplePortrait.shapes.slice(0, 20) } :
        umbrella ? umbrellaSketch : figure ? exampleFigure : freeform ? exampleFreeform : bee ? exampleBee :
        tractor ? exampleTractor : ship ? exampleShip : car ? exampleCar : plainHouse ? exampleHouse : exampleFreeform) },
      { role: 'user', content: input }
    ],
    options: { temperature: 0.1, repeat_penalty: 1, num_predict: figure || portrait || reference ? 6500 : 4096,
      ...(figure || portrait || reference ? { num_ctx: 12288 } : {}) }
  }, fetchDrawing);
  if (code !== 200) return [code, result];
  if (result.done !== true || !result.message?.content) {
    return [502, { error: 'Ollama hat keinen vollständigen Entwurf geliefert.' }];
  }
  const text = result.message.content.trim();
  try {
    const draft = JSON.parse(text);
    return [200, finish(draft)];
  } catch {
    if (result.done_reason === 'length') {
      // Discard the unfinished object and keep the preceding complete objects.
      for (let end = text.lastIndexOf('}'); end >= 0; end = text.lastIndexOf('}', end - 1)) {
        try {
          const draft = JSON.parse(text.slice(0, end + 1) + ']}');
          if (Array.isArray(draft.shapes) && draft.shapes.length) {
            return [200, finish({ ...draft, partial: true })];
          }
        } catch {}
        if (end === 0) break;
      }
    }
    return [502, { error: 'Ollama konnte keinen einfügbaren Entwurf abschließen. Versuche eine kürzere Beschreibung.' }];
  }
}

// Bildersuche „Bild aus dem Internet“: der lokale Dienst holt Suchergebnisse und SVG-Dateien von svgdraw.com,
// weil der Browser sie dort nicht direkt laden darf. Nur Lesen, nur diese eine Seite, nur SVG-Dateien.
const svgdrawOrigin = 'https://svgdraw.com';
function parseSvgdrawResults(html) {
  const found = new Map();
  const decode = text => text.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  for (const tag of html.match(/<img\b[^>]*>/gi) ?? []) {
    const file = tag.match(/svg-files\/([a-z0-9][a-z0-9-]{0,150}\.svg)/i)?.[1];
    if (!file || found.has(file)) continue;
    const alt = tag.match(/\balt\s*=\s*"([^"]*)"/i)?.[1] ?? tag.match(/\btitle\s*=\s*"([^"]*)"/i)?.[1] ?? '';
    found.set(file, decode(alt).trim());
  }
  for (const match of html.matchAll(/svg-files\/([a-z0-9][a-z0-9-]{0,150}\.svg)/gi)) {
    if (!found.has(match[1])) found.set(match[1], '');
  }
  return [...found].slice(0, 60).map(([file, title]) => ({
    file, title: title || file.replace(/\.svg$/i, '').replace(/-/g, ' ')
  }));
}
async function svgdrawSearch(query, page, fetchRemote = fetch) {
  const url = new URL('/gallery', svgdrawOrigin);
  if (query) url.searchParams.set('q', query);
  if (page > 1) url.searchParams.set('page', String(page));
  const response = await fetchRemote(url, { signal: AbortSignal.timeout(15000), redirect: 'follow',
    headers: { 'User-Agent': 'ORIGO-Studio', Accept: 'text/html' } });
  if (!response.ok) return [502, { error: 'svgdraw.com hat nicht geantwortet.' }];
  const html = (await response.text()).slice(0, 3_000_000);
  return [200, { source: 'SvgDraw', license: 'CC BY 4.0 (Quelle „SvgDraw“ nennen); einzelne Symbole MIT, ISC oder Apache 2.0',
    results: parseSvgdrawResults(html) }];
}
async function svgdrawFile(name, fetchRemote = fetch) {
  if (!/^[a-z0-9][a-z0-9-]{0,150}\.svg$/i.test(name)) return null;
  const response = await fetchRemote(new URL('/svg-files/' + name, svgdrawOrigin),
    { signal: AbortSignal.timeout(15000), redirect: 'follow', headers: { 'User-Agent': 'ORIGO-Studio' } });
  if (!response.ok) return null;
  const text = await response.text();
  if (text.length > 4 * 1024 * 1024 || !/<svg\b/i.test(text)) return null;
  return text;
}

function reply(response, code, body) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function createWriting({ prompt }, fetchLocal = fetch) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2000) {
    return [400, { error: 'Schreibauftrag fehlt oder ist zu lang.' }];
  }
  const [code, result] = await askOllama({
    messages: [
      { role: 'system', content: 'Schreibe den gewünschten Text in der Sprache des Auftrags. Gib nur den Entwurf als Klartext aus, ohne Markdown und ohne Vorbemerkung. Verwende Absätze. Für Briefe verwende einen passenden Betreff, eine Anrede und eine Grußformel. Fehlende Namen, Adressen und Daten als Platzhalter in eckigen Klammern lassen. Erfinde keine Angaben.' },
      { role: 'user', content: prompt.trim() }
    ],
    options: { temperature: 0.35, num_predict: 1800 }
  }, fetchLocal);
  if (code !== 200) return [code, result];
  const text = result.message?.content;
  if (result.done !== true || typeof text !== 'string' || !text.trim()) {
    return [502, { error: 'Ollama hat keinen Textentwurf geliefert.' }];
  }
  return [200, { text: text.trim(), partial: result.done_reason === 'length' }];
}

async function createDrawing({ prompt, width, height, reference }, fetchDrawing = fetch) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2000 ||
      ![[210, 297], [297, 210]].some(([w, h]) => w === width && h === height)) {
    return [400, { error: 'Beschreibung oder Seitenformat ungültig.' }];
  }
  if (typeof reference?.label === 'string' && reference.label.length <= 80 &&
      Array.isArray(reference.shapes) && reference.shapes.length > 0 && reference.shapes.length <= 64 &&
      reference.shapes.every(shape => allowedShapes.includes(shape?.shape))) {
    return localDrawing(`Seite ${width} × ${height} mm. Zeichenauftrag: ${prompt}`, fetchDrawing, reference);
  }
  const subject = prompt.trim();
  if (/^(?:(?:bitte\s+)?(?:zeichne|erzeuge|erstelle|male)\s+)?(?:(?:einen|den)\s+)?(?:traktor|trecker|ackerschlepper)(?:\s+aus der vorlage)?[.!\s]*$/i.test(subject)) {
    return [200, { ...exampleTractor, tractorTemplate: true }];
  }
  if (/^(?:(?:bitte\s+)?(?:zeichne|erzeuge|erstelle|male)\s+)?(?:(?:ein|das)\s+)?(?:schiff|boot|motorschiff)(?:\s+aus der vorlage)?[.!\s]*$/i.test(subject)) {
    return [200, { ...exampleShip, shipTemplate: true }];
  }
  if (/^(?:(?:bitte\s+)?(?:zeichne|erzeuge|erstelle|male)\s+)?(?:(?:ein|das)\s+)?(?:auto|pkw)(?:\s+(?:von der seite|in seitenansicht))?(?:\s+aus der vorlage)?[.!\s]*$/i.test(subject)) {
    return [200, { ...exampleCar, carTemplate: true }];
  }
  const hat = gnomeHatClause.exec(subject);
  const colorName = hat?.[1].toLowerCase();
  const hatColor = colorName?.startsWith('#') ? colorName : gnomeHatColors[colorName];
  const simpleGnome = /^(?:(?:bitte\s+)?(?:zeichne|erstelle|male)\s+)?(?:(?:den|einen?|diesen)\s+)?(?:zwerg|wichtel)(?:\s+(?:und\s+)?(mit|ohne)\s+(?:(?:einer|eine|der|die)\s+)?zuckerstange)?(?:\s+aus\s+der\s+vorlage)?[.!\s]*$/i.exec(subject.replace(gnomeHatClause, ''));
  if (simpleGnome) {
    const withCandy = simpleGnome[1]?.toLowerCase() === 'mit';
    return [200, { ...gnomeExample(withCandy, hatColor), gnomeTemplate: withCandy ? 'candy' : 'plain' }];
  }
  if (/^(?:(?:bitte\s+)?(?:zeichne|erstelle|male)\s+)?(?:(?:den|ein(?:en)?|diesen)\s+)?(?:winkenden?\s+)?pinguin(?:\s+aus\s+der\s+vorlage)?[.!\s]*$/i.test(subject)) {
    return [200, { ...penguinExample, penguinTemplate: true }];
  }
  if (/^(?:(?:bitte\s+)?(?:zeichne|erstelle|male)\s+)?(?:(?:den|ein(?:en)?|diesen)\s+)?panda(?:bär(?:en)?)?(?:\s+mit\s+bambus)?(?:\s+aus\s+der\s+vorlage)?[.!\s]*$/i.test(subject)) {
    return [200, { ...pandaExample, pandaTemplate: true }];
  }
  if (/^(?:(?:bitte\s+)?(?:zeichne|erstelle|male)\s+)?(?:(?:den|einen?|diesen)\s+)?igel(?:\s+aus\s+der\s+vorlage)?[.!\s]*$/i.test(subject)) {
    return [200, { ...hedgehogExample, hedgehogTemplate: true }];
  }
  if (/^(?:(?:bitte\s+)?(?:zeichne|erstelle|male)\s+)?(?:das\s+)?(?:schwarz[- ]wei(?:ß|ss)[- ]?)?(?:porträt|portrait|portrat)\s+aus\s+der\s+vorlage[.!\s]*$/i.test(subject)) {
    return [200, { ...examplePortrait, portraitTemplate: true }];
  }
  const referenceFigure = /^(?:(?:bitte\s+)?(?:zeichne|erstelle|male)\s+)?(?:die\s+)?(?:comicfigur|figur)\s+aus\s+der\s+vorlage[.!\s]*$/i;
  const plainPerson = /^(?:(?:bitte\s+)?(?:zeichne|erstelle|male)\s+)?(?:einen?\s+|eine\s+)?(?:menschen?|person|comicfigur)[.!\s]*$/i;
  const plainUmbrella = /^(?:(?:bitte\s+)?(?:zeichne|erstelle|male)\s+)?(?:ein(?:e|en)?\s+)?(?:mann|menschen?|strichfigur|strichmännchen|person)\s+mit\s+(?:(?:einem|dem)\s+)?regenschirm(?:\s+im\s+regen)?[.!\s]*$/i;
  if (plainUmbrella.test(subject)) return [200, { ...umbrellaSketch, umbrellaTemplate: true }];
  if (referenceFigure.test(subject) || plainPerson.test(subject)) {
    return [200, { ...exampleFigure, figureTemplate: true }];
  }
  return localDrawing(`Seite ${width} × ${height} mm. Zeichenauftrag: ${prompt}`, fetchDrawing);

}

if (require.main === module) {
  const provider = 'local';
  const serviceVersion = 32;
  const port = 8766;
  let host = '127.0.0.1:' + port;
  let origin = 'http://' + host;
  // --browser "C:\\...\\msedge.exe" opens ORIGO in that browser; without it (or if it fails) the default browser is used.
  const browserIndex = process.argv.indexOf('--browser');
  const browserPath = browserIndex > 0 ? process.argv[browserIndex + 1] : undefined;
  const openDefaultBrowser = url => {
    exec('start "" "' + url + '"', { windowsHide: true }, error => {
      if (error) console.error('Bitte öffne diese Adresse im Browser: ' + url);
    });
  };
  const openBrowser = url => {
    if (!process.argv.includes('--open') || process.platform !== 'win32') return;
    if (!browserPath || !/\.exe$/i.test(browserPath)) return openDefaultBrowser(url);
    try {
      const child = spawn(browserPath, [url], { detached: true, stdio: 'ignore', windowsHide: false });
      child.once('error', () => openDefaultBrowser(url));
      child.unref();
    } catch {
      openDefaultBrowser(url);
    }
  };
  const server = http.createServer(async (request, response) => {
    if (request.headers.host !== host) return reply(response, 403, { error: 'Nur lokaler Zugriff ist erlaubt.' });
    try {
      if (request.method === 'GET' && request.url === '/') {
        const html = await fs.readFile(path.join(__dirname, 'index.html'), 'utf8');
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return response.end(html.replace('</head>', '<meta name="origo-ai-provider" content="' + provider + '"></head>'));
      }
      // Pictures in „Vorlage“ for „Bild einfügen“: only the folder's own image files, by plain file name.
      if (request.method === 'GET' && request.url === '/api/vorlage-bilder') {
        const entries = await fs.readdir(motifDirectory, { withFileTypes: true }).catch(() => []);
        const files = entries.filter(entry => entry.isFile() && pictureTypes[path.extname(entry.name).toLowerCase()])
          .map(entry => entry.name).sort((a, b) => a.localeCompare(b, 'de'));
        return reply(response, 200, { files });
      }
      if (request.method === 'GET' && request.url.startsWith('/api/vorlage-bild?')) {
        const name = new URL(request.url, origin).searchParams.get('name') ?? '';
        const type = pictureTypes[path.extname(name).toLowerCase()];
        if (!type || path.basename(name) !== name || name.startsWith('.')) return reply(response, 404, {});
        const file = path.join(motifDirectory, name);
        const stat = await fs.stat(file).catch(() => null);
        if (!stat?.isFile() || stat.size > 25 * 1024 * 1024) return reply(response, 404, {});
        response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:" });
        return response.end(await fs.readFile(file));
      }
      if (request.method === 'GET' && request.url.startsWith('/api/svgdraw-suche?')) {
        const params = new URL(request.url, origin).searchParams;
        const query = (params.get('q') ?? '').trim().slice(0, 80);
        const page = Math.max(1, Math.min(50, Number.parseInt(params.get('page') ?? '1', 10) || 1));
        const [code, body] = await svgdrawSearch(query, page).catch(() => [502, { error: 'svgdraw.com ist nicht erreichbar.' }]);
        return reply(response, code, body);
      }
      if (request.method === 'GET' && request.url.startsWith('/api/svgdraw-bild?')) {
        const name = new URL(request.url, origin).searchParams.get('name') ?? '';
        const svg = await svgdrawFile(name).catch(() => null);
        if (!svg) return reply(response, 404, {});
        response.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'max-age=3600',
          'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:" });
        return response.end(svg);
      }
      if (request.method === 'GET' && request.url === '/api/origo-status') {
        return reply(response, 200, { app: 'ORIGO Studio', provider, version: serviceVersion });
      }
      const generate = request.url === '/api/drawing' ? createDrawing : request.url === '/api/writing' ? createWriting :
        request.url === '/api/bolt-measurements' ? extractBoltMeasurements :
        request.url === '/api/motifs' ? manageMotifs : null;
      if (request.method !== 'POST' || !generate) return reply(response, 404, {});
      if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
        return reply(response, 403, { error: 'Nur ORIGO Studio darf den Zeichendienst aufrufen.' });
      }
      let raw = '';
      request.setEncoding('utf8');
      for await (const chunk of request) {
        raw += chunk;
        if (Buffer.byteLength(raw) > ([createWriting, extractBoltMeasurements].includes(generate) ? 16000 : 384000)) {
          return reply(response, 413, { error: 'Anfrage zu groß.' });
        }
      }
      let data;
      try { data = JSON.parse(raw); } catch { return reply(response, 400, { error: 'Ungültige Anfrage.' }); }
      const [code, body] = await generate(data ?? {});
      return reply(response, code, body);
    } catch {
      if (!response.headersSent) reply(response, 502, { error: 'Der KI-Dienst hat nicht geantwortet oder einen ungültigen Entwurf geliefert.' });
    }
  });
  server.on('listening', () => {
    host = '127.0.0.1:' + server.address().port;
    origin = 'http://' + host;
    console.log('ORIGO Studio: ' + origin);
    openBrowser(origin);
  });
  server.once('error', async error => {
    if (error.code !== 'EADDRINUSE') {
      console.error('ORIGO konnte den lokalen Dienst nicht starten: ' + error.code);
      process.exitCode = 1;
      return;
    }
    let active;
    try {
      const response = await fetch(origin + '/api/origo-status', { signal: AbortSignal.timeout(1500), redirect: 'error' });
      if (response.ok) active = await response.json();
    } catch {}
    if (active?.app === 'ORIGO Studio' && active.provider === provider && active.version === serviceVersion) {
      console.log('ORIGO Studio läuft bereits: ' + origin);
      openBrowser(origin);
      return;
    }
    server.once('error', retryError => {
      console.error('Auch der Ausweichport konnte nicht geöffnet werden: ' + retryError.code);
      process.exitCode = 1;
    });
    server.listen(0, '127.0.0.1');
  });
  server.listen(port, '127.0.0.1');
}

module.exports = { createDrawing, createWriting, extractBoltMeasurements, parseSvgdrawResults, svgdrawSearch, svgdrawFile };
