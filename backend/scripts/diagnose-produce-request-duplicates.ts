import 'dotenv/config';
import mongoose, { type PipelineStage } from 'mongoose';

type DuplicateGroup = {
  _id: { buyerId: mongoose.Types.ObjectId; farmerId: mongoose.Types.ObjectId; commodityKey: string };
  count: number;
  requests: Array<{
    requestId: mongoose.Types.ObjectId;
    listingId: mongoose.Types.ObjectId;
    status: string;
    createdAt?: Date;
  }>;
};

export const duplicateActiveProduceRequestPipeline: PipelineStage[] = [
  { $match: { status: { $in: ['pending', 'accepted'] }, commodityKey: { $type: 'string' } } },
  {
    $group: {
      _id: { buyerId: '$buyerId', farmerId: '$farmerId', commodityKey: '$commodityKey' },
      count: { $sum: 1 },
      requests: {
        $push: {
          requestId: '$_id',
          listingId: '$listingId',
          status: '$status',
          createdAt: '$createdAt',
        },
      },
    },
  },
  { $match: { count: { $gt: 1 } } },
  { $sort: { '_id.buyerId': 1, '_id.farmerId': 1, '_id.commodityKey': 1 } },
];

function serializeGroup(group: DuplicateGroup) {
  return {
    buyerId: String(group._id.buyerId),
    farmerId: String(group._id.farmerId),
    commodityKey: group._id.commodityKey,
    count: group.count,
    requests: group.requests.map((request) => ({
      requestId: String(request.requestId),
      buyerId: String(group._id.buyerId),
      farmerId: String(group._id.farmerId),
      commodityKey: group._id.commodityKey,
      listingId: String(request.listingId),
      status: request.status,
      createdAt: request.createdAt?.toISOString() ?? null,
    })),
  };
}

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is required');

  await mongoose.connect(uri, { autoIndex: false, serverSelectionTimeoutMS: 10_000 });
  try {
    const collection = mongoose.connection.collection('producerequests');
    const groups = await collection.aggregate<DuplicateGroup>(duplicateActiveProduceRequestPipeline).toArray();
    const output = {
      mode: 'read-only-diagnostic',
      database: mongoose.connection.name,
      activeStatuses: ['pending', 'accepted'],
      duplicateGroupCount: groups.length,
      duplicateRequestCount: groups.reduce((total, group) => total + group.count, 0),
      groups: groups.map(serializeGroup),
      action: groups.length
        ? 'No records were changed. Review each group and explicitly resolve its active requests before restarting the API.'
        : 'No duplicate active request groups found.',
    };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    if (groups.length) process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error: unknown) => {
    const name = error instanceof Error ? error.name : 'UnknownError';
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[PRODUCE REQUEST DIAGNOSTIC ERROR] ${name}: ${message}\n`);
    process.exitCode = 1;
  });
}
