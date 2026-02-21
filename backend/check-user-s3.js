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

async function checkUserFiles(mobile) {
    console.log(`Checking S3 for mobile: ${mobile}`);
    try {
        const command = new ListObjectsV2Command({
            Bucket: process.env.AWS_S3_BUCKET,
            Prefix: `users/${mobile}/`
        });
        const response = await s3.send(command);
        if (response.Contents && response.Contents.length > 0) {
            console.log('✅ Found files:');
            response.Contents.forEach(c => console.log(` - ${c.Key}`));
        } else {
            console.log('❌ No files found for this mobile prefix.');
        }
    } catch (err) {
        console.error('Error:', err.message);
    }
}

checkUserFiles('8986566181');
