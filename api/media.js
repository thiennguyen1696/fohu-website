// Stream media từ R2 cùng tên miền để gắn watermark FOHU khi tải xuống (tránh lỗi CORS trên canvas).
const { GetObjectCommand } = require('@aws-sdk/client-s3');
const { s3 } = require('./_lib');

const ALLOWED = /^(images|videos|daily|reviews|orders)\/[A-Za-z0-9._/-]+$/;

module.exports = async (req, res) => {
  try {
    if (req.method !== 'GET') return res.status(405).end();
    const key = String((req.query && req.query.k) || '').replace(/^\/+/, '');
    if (!key || key.includes('..') || !ALLOWED.test(key)) return res.status(400).json({ error: 'key' });
    const out = await s3.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET, Key: key }));
    if (out.ContentType) res.setHeader('Content-Type', out.ContentType);
    if (out.ContentLength) res.setHeader('Content-Length', String(out.ContentLength));
    res.setHeader('Cache-Control', 'public, max-age=86400');
    if (out.Body && typeof out.Body.pipe === 'function') {
      out.Body.pipe(res);
    } else if (out.Body && typeof out.Body.transformToByteArray === 'function') {
      const buf = Buffer.from(await out.Body.transformToByteArray());
      res.status(200).end(buf);
    } else {
      res.status(404).end();
    }
  } catch (e) {
    res.status(e && e.$metadata && e.$metadata.httpStatusCode === 404 ? 404 : 500).json({ error: 'media' });
  }
};
