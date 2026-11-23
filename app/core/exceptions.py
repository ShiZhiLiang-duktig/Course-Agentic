"""共享异常类型与接口异常处理器。"""

from fastapi import Request
from fastapi.responses import JSONResponse


class AppError(Exception):
    """可预期业务异常，应返回结构化错误而不是服务器内部错误。"""

    def __init__(self, message: str, status_code: int = 400, code: int = 400):
        """保存对外消息、接口状态码和业务错误码。"""
        self.message = message
        self.status_code = status_code
        self.code = code


async def app_error_handler(request: Request, exc: AppError) -> JSONResponse:
    """将已知业务异常转换为统一接口响应。"""
    return JSONResponse(
        status_code=exc.status_code,
        content={"code": exc.code, "message": exc.message, "data": None},
    )


async def unhandled_error_handler(request: Request, exc: Exception) -> JSONResponse:
    """对客户端隐藏内部细节，同时保留日志排查所需的上下文。"""
    return JSONResponse(
        status_code=500,
        content={"code": 500, "message": "服务器内部错误", "data": None},
    )
