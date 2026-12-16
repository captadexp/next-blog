import {MongoClient, type ObjectId} from 'mongodb';
import {MongoDbAdapter, migrateV1Tasks, type CronTask} from '../src';

async function main() {
    const [database, tasks, deliveries, ...args] = process.argv.slice(2);
    const uri = process.env.MONGO_URI;
    if (
        !uri ||
        !database ||
        !tasks ||
        !deliveries ||
        tasks === deliveries ||
        args.some((a) => !['--apply', '--drained'].includes(a))
    ) {
        throw new Error(
            'Supply MONGO_URI and arguments database tasksCollection deliveryCollection [--apply --drained]',
        );
    }
    const client = new MongoClient(uri);
    const apply = args.includes('--apply');
    const drained = args.includes('--drained');
    try {
        const db = client.db(database);
        const taskRows = db.collection<Omit<CronTask<ObjectId>, 'id'> & {_id?: ObjectId}>(tasks);
        const messages = db.collection(deliveries);
        class Storage extends MongoDbAdapter {
            constructor() {
                super();
            }
            get collection() {
                return Promise.resolve(taskRows);
            }
        }
        const storage = new Storage();
        async function* rows() {
            for await (const {_id, ...task} of taskRows.find().sort({_id: 1})) {
                yield {...task, id: _id} as CronTask<ObjectId>;
            }
        }
        const inventory = await migrateV1Tasks(storage, rows());
        const pending = await messages.countDocuments({status: {$in: ['scheduled', 'processing']}});
        console.log({inventory, pendingDeliveries: pending});
        if (!apply) return;
        if (!drained || inventory.unresolvedFlows || pending)
            throw new Error('Drain v1 deliveries and reconcile active flows first');
        await taskRows.createIndex({queue_id: 1, status: 1, execute_at: 1, _id: 1});
        await taskRows.createIndex({queue_id: 1, status: 1, lease_until: 1, _id: 1});
        await messages.createIndex({queue_id: 1, status: 1, execute_at: 1});
        await messages.createIndex({queue_id: 1, status: 1, delivery_until: 1});
        await messages.createIndex({delivery_token: 1});
        console.log(await migrateV1Tasks(storage, rows(), {apply, drained}));
    } finally {
        await client.close();
    }
}
main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
