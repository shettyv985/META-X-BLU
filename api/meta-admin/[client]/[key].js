// Meta Ads ADMIN MCP server (read + on/off, budgets, rename) for clients that have
// META_<KEY>_ADMIN_PATH_KEY and META_<KEY>_ADMIN_ACCESS_TOKEN set. See lib/meta-admin.js.
const { serve } = require("../../../lib/meta-admin");

module.exports = function handler(req, res) {
  return serve(req, res, req.query && req.query.client);
};
