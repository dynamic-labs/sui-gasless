/** @type {import('next').NextConfig} */
const nextConfig = {
  env: {
    FEE_PAYER_PRIVATE_KEY: process.env.FEE_PAYER_PRIVATE_KEY,
  },
};

module.exports = nextConfig;
