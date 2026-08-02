const crypto = require('crypto');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { Prisma } = require('@prisma/client');
const { getServerSession } = require('next-auth');
const { authOptions } = require('./auth/[...nextauth]');
const { prisma } = require('../../lib/prisma');
const { sendError } = require('../../lib/errors');
const { checkRateLimit, getRateLimitKey } = require('../../lib/rateLimit');
const { processRequestSchema } = require('../../lib/validation');
const { parsePdf } = require('../../lib/pdfParser');
const { chunkText } = require('../../lib/chunker');
const { embedBatch } = require('../../lib/embedder');

// Allow up to 60s on Vercel — PDF parsing and embedding can exceed the 10s default.
export const maxDuration = 60;

/**
 * Process a pending PDF document: chunk, embed, and persist chunks.
 *
 * @param {Object} params
 * @param {string} params.documentId
 * @param {string} params.filePath
 */
async function processDocument({ documentId, filePath }) {
  // Any failure below marks the document FAILED so it can be retried.
  try {
    const parsed = await parsePdf(filePath);

    const { chunks, truncated, totalTokens } = chunkText(parsed.text);
    if (chunks.length === 0) {
      throw new Error('No usable text chunks found.');
    }

    // Generate embeddings in batches.
    // Note: embedder.js guarantees finite, 1536-dimension vectors.
    const batchSize = 96;
    const chunkRecords = [];
    for (let i = 0; i < chunks.length; i += batchSize) {
      const batch = chunks.slice(i, i + batchSize);
      const embeddings = await embedBatch(batch.map((c) => c.content));

      if (embeddings.length !== batch.length) {
        throw new Error('Embedding batch size mismatch');
      }

      embeddings.forEach((embedding, idx) => {
        const chunk = batch[idx];
        chunkRecords.push({
          // Prisma's @default(cuid()) is client-side and does not apply to raw
          // SQL inserts, so generate a unique id here (crypto is built-in).
          id: crypto.randomUUID(),
          documentId,
          content: chunk.content,
          embedding,
          chunkIndex: chunk.chunkIndex,
          pageNumber: chunk.pageNumber ?? null,
          tokenCount: chunk.tokenCount ?? null,
        });
      });
    }

    await prisma.$transaction(async (tx) => {
      // `embedding` is an Unsupported("vector(1536)") column which Prisma's
      // createMany cannot write, so insert via parameterized raw SQL instead.
      await tx.$executeRaw`
        INSERT INTO "Chunk" (id, "documentId", content, "chunkIndex", "pageNumber", "tokenCount", embedding, "createdAt")
        VALUES ${Prisma.join(
          chunkRecords.map(
            (c) => Prisma.sql`(
              ${c.id}, ${c.documentId}, ${c.content}, ${c.chunkIndex},
              ${c.pageNumber}, ${c.tokenCount},
              ${'[' + c.embedding.join(',') + ']'}::vector, NOW()
            )`
          )
        )}
      `;
      await tx.document.update({
        where: { id: documentId },
        data: {
          pageCount: parsed.pageCount,
          totalTokens,
          truncated,
          processingStatus: 'COMPLETED',
          processingError: null,
          // The chunks are the durable record now — drop the stored PDF bytes
          // to save database space. On failure fileData is kept so retries work.
          fileData: null,
        },
      });
    });
  } catch (err) {
    await prisma.document.update({
      where: { id: documentId },
      data: { processingStatus: 'FAILED', processingError: err.message },
    });
    throw err;
  }
}

/**
 * @param {import('next').NextApiRequest} req
 * @param {import('next').NextApiResponse} res
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 405, 'Method not allowed');
  }

  const session = await getServerSession(req, res, authOptions);
  if (!session?.user?.id) {
    return sendError(res, 401, 'You must be signed in to process documents');
  }

  let body;
  try {
    body = processRequestSchema.parse(req.body);
  } catch (err) {
    const issues = err?.issues?.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    return sendError(res, 400, 'Invalid request body', { issues });
  }

  const rateLimit = checkRateLimit({
    key: getRateLimitKey(req, 'process', session.user.id),
    limit: Number(process.env.RATE_LIMIT_PROCESS || '20'),
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || '60000'),
  });

  if (!rateLimit.allowed) {
    return sendError(res, 429, 'Processing rate limit exceeded. Please slow down.', {
      resetAt: rateLimit.resetAt,
    });
  }

  const document = await prisma.document.findFirst({
    where: { id: body.documentId, userId: session.user.id },
  });

  if (!document) {
    return sendError(res, 404, 'Document not found');
  }

  // Atomically claim the document for processing. The conditional update
  // prevents two concurrent requests from both passing the status check.
  const claimed = await prisma.document.updateMany({
    where: {
      id: document.id,
      userId: session.user.id,
      processingStatus: { in: ['PENDING', 'FAILED'] },
    },
    data: { processingStatus: 'PROCESSING' },
  });

  if (claimed.count === 0) {
    const current = await prisma.document.findUnique({
      where: { id: document.id },
      select: { processingStatus: true },
    });
    if (current?.processingStatus === 'PROCESSING') {
      return sendError(res, 409, 'Document is already being processed');
    }
    return sendError(res, 409, 'Document has already been processed');
  }

  // Prefer the PDF bytes stored in the database (works on serverless where the
  // filesystem is ephemeral). parsePdf needs a path, so write a scratch copy to
  // the OS temp dir. Fall back to the local disk path for older dev uploads.
  let filePath;
  let tempCopyPath = null;
  if (document.fileData) {
    tempCopyPath = path.join(os.tmpdir(), `${document.id}.pdf`);
    await fs.writeFile(tempCopyPath, document.fileData);
    filePath = tempCopyPath;
  } else {
    filePath = path.join(process.cwd(), 'tmp', 'uploads', `${document.id}.pdf`);
  }

  try {
    await processDocument({ documentId: document.id, filePath });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Document processing failed:', err);

    const updated = await prisma.document.findUnique({
      where: { id: document.id },
      select: { processingStatus: true, processingError: true },
    });

    return sendError(res, 422, `Processing failed: ${err.message}`, {
      documentId: document.id,
      status: updated?.processingStatus,
      error: updated?.processingError,
    });
  } finally {
    // The os.tmpdir() copy is just a scratch file — the durable bytes live in
    // the database — so always remove it, whether processing failed or not.
    if (tempCopyPath) {
      try {
        await fs.unlink(tempCopyPath);
      } catch {
        // ignore cleanup errors
      }
    }
  }

  // Only delete the temp file on success; a FAILED document must keep its
  // file so that processing can be retried. Not needed when the database
  // copy was used (its scratch file was already removed above).
  if (!tempCopyPath) {
    try {
      await fs.unlink(filePath);
    } catch {
      // ignore cleanup errors
    }
  }

  const finalDocument = await prisma.document.findUnique({
    where: { id: document.id },
    select: {
      id: true,
      title: true,
      fileSize: true,
      pageCount: true,
      totalTokens: true,
      truncated: true,
      processingStatus: true,
      createdAt: true,
    },
  });

  return res.status(200).json({
    success: true,
    document: finalDocument,
    warning: finalDocument?.truncated
      ? 'The PDF text was long and has been truncated for processing. Content near the end of the document may not be searchable.'
      : undefined,
  });
}
