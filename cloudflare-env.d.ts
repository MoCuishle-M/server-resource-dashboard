declare namespace Cloudflare {
  interface Env {
    DB?: D1Database;
    ADMIN_EMAILS?: string;
    NPU_INGEST_TOKEN?: string;
    SERVER_SCHEDULE_SYNC_TOKEN?: string;
    BUCKET?: R2Bucket;
  }
}
