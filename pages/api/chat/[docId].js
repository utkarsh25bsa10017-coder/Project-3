const { getServerSession } = require('next-auth');
const { authOptions } = require('../auth/[...nextauth]');
const { listMessagesForDocument, getDocumentById } = require('../../../lib/db');
const { sendError } = require('../../../lib/errors');
const { checkRateLimit, getRateLimitKey } = require('../../../lib/rateLimit');
const { documentIdParamSchema } = require('../../../lib/validation');

// Only these Document fields are safe to expose to clients (never userId).
function toSafeDocument(document) {
  return {
    id: document.id,
    title: document.title,
    fileSize: document.fileSize,
    pageCount: document.pageCount,
    totalTokens: document.totalTokens,
    truncated: document.truncated,
    processingStatus: document.processingStatus,
    processingError: document.processingError,
    createdAt: document.createdAt,
  };
}

/**
 * @param {import('next').NextApiRequest} req
 * @param {import('next').NextApiResponse} res
 */
export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return sendError(res, 405, 'Method not allowed');
  }

  const session = await getServerSession(req, res, authOptions);
  if (!session?.user?.id) {
    return sendError(res, 401, 'You must be signed in');
  }

  let docId;
  try {
    docId = documentIdParamSchema.parse(req.query).docId;
  } catch (err) {
    const issues = err?.issues?.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    return sendError(res, 400, 'Invalid document id', { issues });
  }

  const rateLimit = checkRateLimit({
    key: getRateLimitKey(req, 'chat:get', session.user.id),
    limit: 60,
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || '60000'),
  });

  if (!rateLimit.allowed) {
    return sendError(res, 429, 'Too many requests. Please slow down.', {
      resetAt: rateLimit.resetAt,
    });
  }

  const document = await getDocumentById(docId, session.user.id);
  if (!document) {
    return sendError(res, 404, 'Document not found');
  }

  try {
    const messages = await listMessagesForDocument(docId, session.user.id, { take: 200 });
    return res.status(200).json({
      success: true,
      document: toSafeDocument(document),
      messages,
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Failed to load chat history:', err);
    return sendError(res, 500, 'Failed to load chat history');
  }
}
