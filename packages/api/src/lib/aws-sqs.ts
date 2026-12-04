import {
  resolveAwsRuntimeCredentials,
  signAwsV4Request,
  type AwsCredentialResolver,
} from "./aws-sigv4.js";

export interface SendSqsMessageInput {
  queueUrl: string;
  body: string;
  delaySeconds?: number;
  fetchFn?: typeof fetch;
  resolveCredentials?: AwsCredentialResolver;
}

function parseSqsRegion(queueUrl: string): string {
  const parsed = new URL(queueUrl);
  const match = /^sqs\.([a-z0-9-]+)\.amazonaws\.com$/i.exec(parsed.hostname);
  if (match) return match[1]!;
  return (
    process.env.AWS_REGION?.trim()
    || process.env.HOUSE_OBJECT_STORAGE_REGION?.trim()
    || "us-west-1"
  );
}

export async function sendSqsMessage(input: SendSqsMessageInput): Promise<{ messageId: string }> {
  const delaySeconds = input.delaySeconds ?? 0;
  if (!Number.isInteger(delaySeconds) || delaySeconds < 0 || delaySeconds > 900) {
    throw new Error("SQS DelaySeconds must be an integer between 0 and 900");
  }
  const region = parseSqsRegion(input.queueUrl);
  const resolveCreds = input.resolveCredentials ?? resolveAwsRuntimeCredentials;
  const credentials = await resolveCreds(region);
  const fetchFn = input.fetchFn ?? fetch;

  const payload = JSON.stringify({
    QueueUrl: input.queueUrl,
    MessageBody: input.body,
    ...(delaySeconds > 0 ? { DelaySeconds: delaySeconds } : {}),
  });

  const signed = signAwsV4Request({
    url: `https://sqs.${region}.amazonaws.com/`,
    method: "POST",
    region,
    service: "sqs",
    headers: {
      "content-type": "application/x-amz-json-1.0",
      "x-amz-target": "AmazonSQS.SendMessage",
    },
    body: payload,
    credentials,
  });

  const response = await fetchFn(signed.url, {
    method: signed.method,
    headers: signed.headers,
    body: signed.body,
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`SQS SendMessage failed with HTTP ${response.status}`);
  }
  const data = (await response.json()) as { MessageId?: string };
  if (!data.MessageId) {
    throw new Error("SQS SendMessage response missing MessageId");
  }
  return { messageId: data.MessageId };
}
