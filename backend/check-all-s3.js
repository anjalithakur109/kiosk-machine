const { S3Client, ListObjectsV2Command } = require('@aws-sdk/client-s3');
const path = require('path');
const fs = require('fs');

const envPath = path.join(__dirname, '../.env');
if (fs.existsSync(envPath)) {
    require('dotenv').config({ path: envPath });
}

const s3 = new S3Client({
    region: process.env.AWS_REGION,
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    }
});

async function findAnySelfie() {
    console.log(`Searching all objects in bucket: ${process.env.AWS_S3_BUCKET}`);
    try {
        const command = new ListObjectsV2Command({
            Bucket: process.env.AWS_S3_BUCKET,
        });
        const response = await s3.send(command);
        if (response.Contents && response.Contents.length > 0) {
            console.log('✅ Found files in bucket:');
            response.Contents.forEach(c => console.log(` - ${c.Key}`));
        } else {
            console.log('❌ Bucket is completely empty.');
        }
    } catch (err) {
        console.error('Error:', err.message);
    }
}

findAnySelfie();
