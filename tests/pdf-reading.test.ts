import test from 'node:test';
import assert from 'node:assert';
import { readPdfPage, savePdfPage, readPdfView, savePdfView, stepZoom, PDF_PAGES_KEY } from '../src/lib/pdfReading';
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
  assert.equal(stepZoom(2.5, 1), 2.5);
  assert.equal(stepZoom(0.75, -1), 0.75);
  const s = memoryStorage();
  assert.deepEqual(readPdfView(s), { zoom: 1, invert: false });
  savePdfView({ zoom: 1.5, invert: true }, s);
  assert.deepEqual(readPdfView(s), { zoom: 1.5, invert: true });
  s.setItem('fayun_pdf_view', '{"zoom":7}');
  assert.equal(readPdfView(s).zoom, 1);
});
