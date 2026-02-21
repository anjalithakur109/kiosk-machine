const { S3Client, ListBucketsCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');
const path = require('path');
const fs = require('fs');

// Load .env
const envPath = path.join(__dirname, '../.env');
if (fs.existsSync(envPath)) {
    require('dotenv').config({ path: envPath });
}

const s3 = new S3Client({
    region: process.env.AWS_REGION,
    credentials: {
        accessKey_id: process.env.AWS_ACCESS_KEY_ID, // Fixed typo from earlier placeholder logic if any, wait, my logic used accessKeyId
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    }
});

async function testConnection() {
    console.log('Testing S3 Connection...');
    console.log('Region:', process.env.AWS_REGION);
    console.log('Bucket:', process.env.AWS_S3_BUCKET);

    try {
        const command = new ListObjectsV2Command({
            Bucket: process.env.AWS_S3_BUCKET,
            MaxKeys: 5
        });
        const response = await s3.send(command);
        console.log('✅ Connection Successful!');
        console.log('Objects in bucket (first 5):', response.Contents ? response.Contents.map(c => c.Key) : 'Empty Bucket');
    } catch (err) {
        console.error('❌ Connection Failed!');
        console.error('Error Name:', err.name);
        console.error('Error Message:', err.message);
    }
}

testConnection();
