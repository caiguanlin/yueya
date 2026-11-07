package com.yueya.auth.dto;

import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

public final class AuthDtos {

    private AuthDtos() {
    }

    /** 登录/注册前先取的一次性挑战：nonce 只能用一次，publicKey 为 Base64 的 RSA SPKI(DER)。 */
    public record Challenge(String nonce, String publicKey, int expiresIn) {
    }

    /**
     * 登录/注册请求体（数字信封），三个字段都是 Base64：
     * key = RSA-OAEP(SHA-256) 包裹的 AES-256 原始密钥，iv = 12 字节 GCM IV，data = AES-GCM 密文（末尾带 16 字节 tag）。
     * 长度上限只是防止超大请求体，正常信封远小于此。
     */
    public record SealedRequest(
            @NotBlank(message = "登录凭证无效，请重试") @Size(max = 1024, message = "登录凭证无效，请重试") String key,
            @NotBlank(message = "登录凭证无效，请重试") @Size(max = 64, message = "登录凭证无效，请重试") String iv,
            @NotBlank(message = "登录凭证无效，请重试") @Size(max = 8192, message = "登录凭证无效，请重试") String data) {
    }

    /** 信封里的明文都带服务端下发的 nonce，解开后用它核销、防重放。 */
    public interface SealedPayload {
        String nonce();
    }

    public record RegisterRequest(
            @NotBlank(message = "登录请求无效，请重试") @Pattern(regexp = "[0-9a-f]{32}", message = "登录请求无效，请重试") String nonce,
            @NotBlank(message = "邮箱不能为空") @Email(message = "邮箱格式不正确") String email,
            @NotBlank(message = "密码不能为空") @Size(min = 8, max = 64, message = "密码长度需为 8-64 位") String password,
            @Size(max = 32, message = "昵称最多 32 字") String nickname) implements SealedPayload {
    }

    public record LoginRequest(
            @NotBlank(message = "登录请求无效，请重试") @Pattern(regexp = "[0-9a-f]{32}", message = "登录请求无效，请重试") String nonce,
            @NotBlank(message = "邮箱不能为空") String email,
            @NotBlank(message = "密码不能为空") String password) implements SealedPayload {
    }

    public record UserInfo(Long id, String email, String nickname) {
    }

    public record LoginResponse(String token, UserInfo user) {
    }
}
