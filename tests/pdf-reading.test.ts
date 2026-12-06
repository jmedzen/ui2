import test from 'node:test';
import assert from 'node:assert';
import { readPdfPage, savePdfPage, readPdfView, savePdfView, stepZoom, fitPageZoom, clampZoom, PDF_PAGES_KEY } from '../src/lib/pdfReading';
import { mergeLearningValue } from '../src/lib/learningBackup';

function memoryStorage() {
  const store = new Map<string, string>();
  return { store, getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
}

test('remembers the page per document, ignoring the origin', () => {
  const s = memoryStorage();
  assert.equal(readPdfPage('/api/proxy?u=a.pdf', s), 1);
  savePdfPage('https://ui2.example/api/proxy?u=a.pdf', 12, s, 100);
  assert.equal(readPdfPage('/api/proxy?u=a.pdf', s), 12);
  const older = JSON.stringify({ '/api/proxy?u=a.pdf': { p: 3, at: 50 } });
  assert.equal(mergeLearningValue(PDF_PAGES_KEY, s.store.get(PDF_PAGES_KEY)!, older), s.store.get(PDF_PAGES_KEY));
});

test('zoom steps and view prefs', () => {
  assert.equal(stepZoom(1, 1), 1.25);
  assert.equal(stepZoom(1, -1), 0.75);
  assert.equal(stepZoom(2.5, 1), 3);
  assert.equal(stepZoom(3, 1), 3);
  assert.equal(stepZoom(0.5, -1), 0.5);
  // A pinch can leave the zoom between steps: the next step is the nearest one past it.
  assert.equal(stepZoom(1.1, 1), 1.25);
  assert.equal(stepZoom(1.1, -1), 1);
  const s = memoryStorage();
  assert.deepEqual(readPdfView(s), { zoom: 1, fit: 'width', invert: false });
  savePdfView({ zoom: 1.5, fit: 'none', invert: true }, s);
  assert.deepEqual(readPdfView(s), { zoom: 1.5, fit: 'none', invert: true });
  savePdfView({ zoom: 0.6, fit: 'page', invert: false }, s);
  assert.equal(readPdfView(s).fit, 'page');
  s.setItem('fayun_pdf_view', '{"zoom":7}');
  assert.equal(readPdfView(s).zoom, 1);
  // Prefs saved before fit modes: 100% meant fit width, anything else a fixed zoom.
  s.setItem('fayun_pdf_view', '{"zoom":1,"invert":false}');
  assert.equal(readPdfView(s).fit, 'width');
  s.setItem('fayun_pdf_view', '{"zoom":2,"invert":false}');
  assert.deepEqual(readPdfView(s), { zoom: 2, fit: 'none', invert: false });
  // A pinched zoom between steps is kept.
  s.setItem('fayun_pdf_view', '{"zoom":1.37,"fit":"none"}');
  assert.equal(readPdfView(s).zoom, 1.37);
});

test('fit page zoom shows a whole page inside the pane', () => {
  // A4 portrait (ratio √2) in a 600×500 pane: page height must fit 500.
  const z = fitPageZoom(600, 500, Math.SQRT2);
  assert.ok(600 * z * Math.SQRT2 <= 501, `page height ${600 * z * Math.SQRT2}`);
  // A pane taller than the page: never wider than the pane.
  assert.equal(fitPageZoom(300, 2000, Math.SQRT2), 1);
  // Landscape page (after rotate) in a tall phone pane: fit width already shows it whole.
  assert.equal(fitPageZoom(360, 500, 1 / Math.SQRT2), 1);
  assert.equal(fitPageZoom(0, 500, 1), 1);
  assert.equal(clampZoom(10), 3);
  assert.equal(clampZoom(0.1), 0.5);
  assert.equal(clampZoom(NaN), 1);
});
