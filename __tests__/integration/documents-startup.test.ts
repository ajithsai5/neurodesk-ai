import { expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/modules/rag', () => ({ ingestDocument: vi.fn() }));
vi.mock('@/modules/rag/document-service', () => ({
  resetStuckDocuments: vi.fn(),
  listDocuments: vi.fn(() => []),
  getLibraryUsage: vi.fn(() => ({})),
}));

it('defers recovery until the first request and leaves subsequent uploads alone', async () => {
  const { resetStuckDocuments, listDocuments } = await import('@/modules/rag/document-service');
  const { GET, POST } = await import('@/app/api/documents/route');
  expect(resetStuckDocuments).not.toHaveBeenCalled();

  const request = new NextRequest('http://localhost/api/documents', {
    method: 'POST', body: new FormData(),
  });
  expect((await POST(request)).status).toBe(400);
  expect(resetStuckDocuments).toHaveBeenCalledWith('default');
  expect((await GET()).status).toBe(200);
  expect(listDocuments).toHaveBeenCalled();
  expect(resetStuckDocuments).toHaveBeenCalledTimes(1);
});
