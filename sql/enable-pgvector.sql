-- pgvector setup for the RAG pipeline.
--
-- IMPORTANT: run this AFTER `npx prisma db push`. Prisma cannot create the
-- Unsupported("vector(1536)") column, so the embedding column and the
-- similarity-search index are added here:
--
--   psql "$DATABASE_URL" -f sql/enable-pgvector.sql

CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE "Chunk" ADD COLUMN IF NOT EXISTS embedding vector(1536);

CREATE INDEX IF NOT EXISTS chunk_embedding_hnsw_idx
  ON "Chunk" USING hnsw (embedding vector_cosine_ops);
