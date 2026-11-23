"""登录认证请求与响应模型。"""

from pydantic import BaseModel, Field


class LoginRequest(BaseModel):
    """登录接口接收的账号密码。"""
    username: str = Field(min_length=1, max_length=50)
    password: str = Field(min_length=1, max_length=100)


class UserOut(BaseModel):
    """返回给浏览器的安全用户字段。"""
    id: int
    username: str
    role: str

    model_config = {"from_attributes": True}


class TokenResponse(BaseModel):
    """访问令牌及前端所需用户信息。"""
    access_token: str
    token_type: str = "bearer"
    user: UserOut
