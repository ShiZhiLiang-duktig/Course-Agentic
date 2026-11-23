"""文档入库任务的消息发布与消费。"""

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable

import aio_pika
from aio_pika import DeliveryMode, ExchangeType, Message

from app.core.config import settings

logger = logging.getLogger(__name__)


async def publish_document_task(document_id: int) -> None:
    """发布只包含文档标识的持久化任务。"""
    connection = await aio_pika.connect_robust(settings.rabbitmq_url)
    try:
        channel = await connection.channel()
        exchange = await channel.declare_exchange(
            settings.rabbitmq_exchange, ExchangeType.DIRECT, durable=True
        )
        # 发布前先声明死信拓扑，避免后台任务未启动时消息无法路由。
        await channel.declare_exchange(settings.rabbitmq_dlx, ExchangeType.DIRECT, durable=True)
        queue = await channel.declare_queue(
            settings.rabbitmq_queue,
            durable=True,
            arguments={
                "x-dead-letter-exchange": settings.rabbitmq_dlx,
                "x-dead-letter-routing-key": settings.rabbitmq_routing_key,
            },
        )
        await queue.bind(exchange, routing_key=settings.rabbitmq_routing_key)
        message = Message(
            body=json.dumps({"document_id": document_id}).encode("utf-8"),
            content_type="application/json",
            delivery_mode=DeliveryMode.PERSISTENT,
        )
        await exchange.publish(message, routing_key=settings.rabbitmq_routing_key)
    finally:
        await connection.close()


async def consume(handler: Callable[[int], Awaitable[None]]) -> None:
    """顺序消费任务，并执行有限重试和死信处理。"""
    connection = await aio_pika.connect_robust(settings.rabbitmq_url)
    channel = await connection.channel()
    # 限制未确认消息数量，避免单个后台进程同时承担过多耗时任务。
    await channel.set_qos(prefetch_count=2)

    dlx = await channel.declare_exchange(settings.rabbitmq_dlx, ExchangeType.DIRECT, durable=True)
    dlq = await channel.declare_queue(settings.rabbitmq_dlq, durable=True)
    await dlq.bind(dlx, routing_key=settings.rabbitmq_routing_key)

    exchange = await channel.declare_exchange(
        settings.rabbitmq_exchange, ExchangeType.DIRECT, durable=True
    )
    queue = await channel.declare_queue(
        settings.rabbitmq_queue,
        durable=True,
        arguments={
            "x-dead-letter-exchange": settings.rabbitmq_dlx,
            "x-dead-letter-routing-key": settings.rabbitmq_routing_key,
        },
    )
    await queue.bind(exchange, routing_key=settings.rabbitmq_routing_key)

    logger.info("Worker 已启动，等待文档入库任务...")
    async with queue.iterator() as iterator:
        async for message in iterator:
            try:
                payload = json.loads(message.body.decode("utf-8"))
                document_id = int(payload["document_id"])
                await handler(document_id)
                await message.ack()
            except Exception as exc:
                # 入库异常携带持久化重试次数；成功后才确认消息，否则重入队或进入死信。
                retry_count = getattr(exc, "retry_count", 99)
                logger.exception("处理文档失败（retry=%s）", retry_count)
                if retry_count < 3:
                    await asyncio.sleep(2)
                    await message.nack(requeue=True)
                else:
                    logger.error("超过重试次数，消息进入死信队列")
                    await message.nack(requeue=False)
