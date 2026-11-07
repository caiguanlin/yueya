package com.yueya.auth;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.yueya.auth.dto.AuthDtos.Challenge;
import com.yueya.auth.dto.AuthDtos.SealedPayload;
import com.yueya.auth.dto.AuthDtos.SealedRequest;
import com.yueya.common.BizException;
import com.yueya.config.AppProperties;
import jakarta.validation.ConstraintViolation;
import jakarta.validation.Validator;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.OAEPParameterSpec;
import javax.crypto.spec.PSource;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.security.spec.MGF1ParameterSpec;
import java.time.Duration;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Set;
import java.util.stream.Collectors;

/**
 * 登录凭证的传输加密（数字信封），避免密码以明文出现在请求体、代理和日志里，并阻止同一份请求被重放。
 * <p>
 * 流程：前端先 {@code POST /auth/challenge} 拿到一次性 nonce 和 RSA 公钥；用随机 AES-256-GCM 密钥加密
 * {@code {nonce, email, password...}} JSON，再用 RSA-OAEP(SHA-256, MGF1-SHA-256) 包裹 AES 原始密钥；
 * 服务端解开后做字段校验、核销 nonce。前端实现见 {@code yueya-web/src/api/authCrypto.ts}。
 * <p>
 * 密钥对在进程启动时生成、只存在内存里；前端每次提交前才取挑战，所以重启后旧公钥自然作废不影响使用。
 * 多实例部署时各实例密钥不同，需要会话粘滞或改成共享密钥。
 * <p>
 * 这只是 HTTPS 之外的一层保护：能挡住被动嗅探和重放，挡不住能替换公钥的中间人，生产仍必须走 HTTPS。
 */
@Service
public class CredentialCryptoService {

    static final String NONCE_PREFIX = "auth:nonce:";
    static final OAEPParameterSpec OAEP_SHA256 =
            new OAEPParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA256, PSource.PSpecified.DEFAULT);
    private static final int RSA_BITS = 2048;
    private static final int AES_KEY_BYTES = 32;
    private static final int GCM_IV_BYTES = 12;
    private static final int GCM_TAG_BITS = 128;
    private static final String INVALID_ENVELOPE = "登录凭证无效，请重试";

    private final KeyPair keyPair;
    private final String publicKeyBase64;
    private final Duration challengeTtl;
    private final StringRedisTemplate redis;
    private final ObjectMapper objectMapper;
    private final Validator validator;
    private final SecureRandom random = new SecureRandom();

    public CredentialCryptoService(AppProperties props, StringRedisTemplate redis, ObjectMapper objectMapper,
                                   Validator validator) {
        try {
            KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA");
            generator.initialize(RSA_BITS);
            this.keyPair = generator.generateKeyPair();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("JDK 不支持 RSA", e);
        }
        this.publicKeyBase64 = Base64.getEncoder().encodeToString(keyPair.getPublic().getEncoded());
        this.challengeTtl = Duration.ofSeconds(props.auth().challengeTtlSeconds());
        this.redis = redis;
        this.objectMapper = objectMapper;
        this.validator = validator;
    }

    /** 下发一次性 nonce（写入 Redis，到期自动失效）和当前公钥。 */
    public Challenge newChallenge() {
        byte[] buf = new byte[16];
        random.nextBytes(buf);
        String nonce = HexFormat.of().formatHex(buf);
        redis.opsForValue().set(NONCE_PREFIX + nonce, "1", challengeTtl);
        return new Challenge(nonce, publicKeyBase64, (int) challengeTtl.toSeconds());
    }

    /**
     * 解开信封、按 Bean Validation 校验字段、核销 nonce。
     * 解不开（公钥已换、密文被改、Base64 不合法）一律返回同一提示，不区分原因。
     */
    public <T extends SealedPayload> T open(SealedRequest request, Class<T> type) {
        String json;
        try {
            json = decrypt(request);
        } catch (GeneralSecurityException | IllegalArgumentException e) {
            throw new BizException(400, INVALID_ENVELOPE);
        }
        T payload;
        try {
            payload = objectMapper.readValue(json, type);
        } catch (JsonProcessingException e) {
            throw new BizException(400, INVALID_ENVELOPE);
        }
        Set<ConstraintViolation<T>> violations = validator.validate(payload);
        if (!violations.isEmpty()) {
            throw new BizException(400, violations.stream()
                    .map(ConstraintViolation::getMessage)
                    .distinct()
                    .collect(Collectors.joining("；")));
        }
        consumeNonce(payload.nonce());
        return payload;
    }

    private String decrypt(SealedRequest request) throws GeneralSecurityException {
        byte[] wrappedKey = Base64.getDecoder().decode(request.key());
        byte[] iv = Base64.getDecoder().decode(request.iv());
        byte[] data = Base64.getDecoder().decode(request.data());
        if (iv.length != GCM_IV_BYTES) {
            throw new GeneralSecurityException("IV 长度不正确");
        }
        // Cipher 不是线程安全的，每次新建
        Cipher rsa = Cipher.getInstance("RSA/ECB/OAEPPadding");
        rsa.init(Cipher.DECRYPT_MODE, keyPair.getPrivate(), OAEP_SHA256);
        byte[] aesKey = rsa.doFinal(wrappedKey);
        if (aesKey.length != AES_KEY_BYTES) {
            throw new GeneralSecurityException("AES 密钥长度不正确");
        }
        Cipher aes = Cipher.getInstance("AES/GCM/NoPadding");
        aes.init(Cipher.DECRYPT_MODE, new SecretKeySpec(aesKey, "AES"), new GCMParameterSpec(GCM_TAG_BITS, iv));
        return new String(aes.doFinal(data), StandardCharsets.UTF_8);
    }

    /** nonce 只能用一次：删除成功才算有效，不存在（过期或已用过）就拒绝。 */
    private void consumeNonce(String nonce) {
        if (!Boolean.TRUE.equals(redis.delete(NONCE_PREFIX + nonce))) {
            throw new BizException(400, "登录请求已过期，请重试");
        }
    }
}
