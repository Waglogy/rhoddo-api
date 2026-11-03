// Permanently blanks the bank details hosts saved before Rhoddo moved to direct
// Razorpay payments. Shows a count only, unless run with --confirm:
//
//   npx tsx scripts/clear-host-bank-details.ts
//   npx tsx scripts/clear-host-bank-details.ts --confirm
//
// It uses DATABASE_URL, so check which database that points to before confirming.

import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const withBankDetails = {
  OR: [
    { payoutAccountName: { not: null } },
    { payoutAccountNo: { not: null } },
    { payoutIfsc: { not: null } },
  ],
};

async function main() {
  const database = new URL(process.env.DATABASE_URL ?? '').host;
  const count = await prisma.organizer.count({ where: withBankDetails });
  console.log(`${database}: ${count} host(s) have saved bank details.`);

  if (!process.argv.includes('--confirm')) {
    console.log('Nothing changed. Run again with --confirm to permanently clear them.');
    return;
  }

  const { count: cleared } = await prisma.organizer.updateMany({
    where: withBankDetails,
    data: { payoutAccountName: null, payoutAccountNo: null, payoutIfsc: null },
  });
  console.log(`Cleared bank details for ${cleared} host(s).`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
