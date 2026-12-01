import { AgentCoreApplication, type AgentCoreApplicationProps } from '@aws/agentcore-cdk';
import {
  Stack, CfnOutput, Duration, type StackProps, aws_lambda as lambda,
  aws_lambda_event_sources as sources, aws_sqs as sqs, aws_secretsmanager as sm,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as path from 'node:path';

export interface AgentCoreStackProps extends StackProps {
  application: AgentCoreApplicationProps;
}

export class AgentCoreStack extends Stack {
  constructor(scope: Construct, id: string, props: AgentCoreStackProps) {
    super(scope, id, props);
    const app = new AgentCoreApplication(this, 'Application', props.application);
    const runtime = app.runtime('agent');
    runtime.grant(['bedrock:InvokeModel'], [
      `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/eu.anthropic.claude-sonnet-5-5`,
      'arn:aws:bedrock:eu-*::foundation-model/anthropic.claude-sonnet-5-5',
    ]);
    const hookSecret = new sm.Secret(this, 'HookSecret', {
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
    });
    const appSecret = sm.Secret.fromSecretNameV2(this, 'GitHubApp', 'example-reviewer/github-app');
    const deadLetterQueue = new sqs.Queue(this, 'Unprocessed', {
      fifo: true, retentionPeriod: Duration.days(14), enforceSSL: true,
    });
    const queue = new sqs.Queue(this, 'ReviewJobs', {
      fifo: true, visibilityTimeout: Duration.minutes(12), enforceSSL: true,
      deadLetterQueue: { queue: deadLetterQueue, maxReceiveCount: 4 },
    });
    const code = lambda.Code.fromAsset(path.resolve(process.cwd(), '../../webhook'), {
      exclude: ['test', 'test/**'],
    });
    const receiver = new lambda.Function(this, 'Receive', {
      runtime: lambda.Runtime.NODEJS_22_X, handler: 'receiver.handler', code,
      timeout: Duration.seconds(10), memorySize: 256,
      environment: { HOOK_SECRET: hookSecret.secretArn, QUEUE_URL: queue.queueUrl },
    });
    hookSecret.grantRead(receiver);
    queue.grantSendMessages(receiver);
    const url = receiver.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    const worker = new lambda.Function(this, 'Review', {
      runtime: lambda.Runtime.NODEJS_22_X, handler: 'worker.handler', code,
      timeout: Duration.minutes(2), memorySize: 512,
      environment: { APP_SECRET: appSecret.secretName, RUNTIME_ARN: runtime.runtimeArn, QUEUE_URL: queue.queueUrl },
    });
    queue.grantSendMessages(worker);
    runtime.grantInvoke(worker);
    appSecret.grantRead(worker);
    worker.addEventSource(new sources.SqsEventSource(queue, { batchSize: 1 }));
    new CfnOutput(this, 'WebhookUrl', { value: url.url });
    new CfnOutput(this, 'WebhookSecretArn', { value: hookSecret.secretArn });
    new CfnOutput(this, 'WorkerName', { value: worker.functionName });
    new CfnOutput(this, 'DeadLetterQueueUrl', { value: deadLetterQueue.queueUrl });
  }
}
