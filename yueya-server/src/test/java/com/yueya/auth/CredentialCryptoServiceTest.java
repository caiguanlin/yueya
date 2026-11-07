package com.yueya.auth;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.yueya.auth.dto.AuthDtos.Challenge;
import com.yueya.auth.dto.AuthDtos.LoginRequest;
import com.yueya.auth.dto.AuthDtos.RegisterRequest;
import com.yueya.auth.dto.AuthDtos.SealedRequest;
import com.yueya.common.BizException;
import com.yueya.config.AppProperties;
import jakarta.validation.Validation;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.spec.X509EncodedKeySpec;
import java.time.Duration;
import java.util.Base64;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class CredentialCryptoServiceTest {

    @Mock
    private StringRedisTemplate redis;
    @Mock
    private ValueOperations<String, String> valueOps;

    private CredentialCryptoService service;

    @BeforeEach
    void setUp() {
        when(redis.opsForValue()).thenReturn(valueOps);
        AppProperties props = new AppProperties(null, new AppProperties.Auth(120), null, null);
        service = new CredentialCryptoService(props, redis, new ObjectMapper(),
                Validation.buildDefaultValidatorFactory().getValidator());
    }

    @Test
    void challengeStoresNonceWithTtl() {
        Challenge ch = service.newChallenge();

        assertTrue(ch.nonce().matches("[0-9a-f]{32}"));
        assertEquals(120, ch.expiresIn());
        verify(valueOps).set(eq(CredentialCryptoService.NONCE_PREFIX + ch.nonce()), eq("1"), eq(Duration.ofSeconds(120)));
    }

    @Test
    void opensEnvelopeAndConsumesNonce() throws Exception {
        Challenge ch = service.newChallenge();
        when(redis.delete(CredentialCryptoService.NONCE_PREFIX + ch.nonce())).thenReturn(true);
        String json = "{\"nonce\":\"" + ch.nonce() + "\",\"email\":\"a@b.com\",\"password\":\"p@ss 密码\"}";

        LoginRequest req = service.open(seal(ch.publicKey(), json), LoginRequest.class);

        assertEquals("a@b.com", req.email());
        assertEquals("p@ss 密码", req.password());
        assertEquals(ch.nonce(), req.nonce());
    }

    @Test
    void replayIsRejected() throws Exception {
        Challenge ch = service.newChallenge();
        when(redis.delete(anyString())).thenReturn(false);
        String json = "{\"nonce\":\"" + ch.nonce() + "\",\"email\":\"a@b.com\",\"password\":\"password123\"}";

        BizException e = assertThrows(BizException.class, () -> service.open(seal(ch.publicKey(), json), LoginRequest.class));

        assertEquals(400, e.getCode());
        assertTrue(e.getMessage().contains("已过期"));
    }

    @Test
    void tamperedCiphertextIsRejected() throws Exception {
        Challenge ch = service.newChallenge();
        String json = "{\"nonce\":\"" + ch.nonce() + "\",\"email\":\"a@b.com\",\"password\":\"password123\"}";
        SealedRequest sealed = seal(ch.publicKey(), json);
        byte[] data = Base64.getDecoder().decode(sealed.data());
        data[0] ^= 0x01;
        SealedRequest tampered = new SealedRequest(sealed.key(), sealed.iv(), Base64.getEncoder().encodeToString(data));

        BizException e = assertThrows(BizException.class, () -> service.open(tampered, LoginRequest.class));

        assertEquals(400, e.getCode());
        assertTrue(e.getMessage().contains("无效"));
        verify(redis, never()).delete(anyString());
    }

    @Test
    void garbageEnvelopeIsRejected() {
        service.newChallenge();

        BizException e = assertThrows(BizException.class,
                () -> service.open(new SealedRequest("not base64!", "AAAA", "AAAA"), LoginRequest.class));

        assertEquals(400, e.getCode());
        verify(redis, never()).delete(anyString());
    }

    @Test
    void validatesFieldsAfterDecrypt() throws Exception {
        Challenge ch = service.newChallenge();
        String json = "{\"nonce\":\"" + ch.nonce() + "\",\"email\":\"not-an-email\",\"password\":\"short\"}";

        BizException e = assertThrows(BizException.class,
                () -> service.open(seal(ch.publicKey(), json), RegisterRequest.class));

        assertEquals(400, e.getCode());
        assertTrue(e.getMessage().contains("邮箱格式不正确"));
        assertTrue(e.getMessage().contains("密码长度需为 8-64 位"));
        verify(redis, never()).delete(anyString());
    }

    @Test
    void forgedNonceFailsValidation() throws Exception {
        Challenge ch = service.newChallenge();
        String json = "{\"nonce\":\"../evil\",\"email\":\"a@b.com\",\"password\":\"password123\"}";

        BizException e = assertThrows(BizException.class, () -> service.open(seal(ch.publicKey(), json), LoginRequest.class));

        assertTrue(e.getMessage().contains("登录请求无效"));
        verify(redis, never()).delete(anyString());
    }

    /** 与前端 authCrypto.ts 相同的封装：随机 AES-256-GCM 加密 JSON，RSA-OAEP(SHA-256) 包裹 AES 密钥。 */
    static SealedRequest seal(String publicKeyBase64, String json) throws Exception {
        PublicKey publicKey = KeyFactory.getInstance("RSA")
                .generatePublic(new X509EncodedKeySpec(Base64.getDecoder().decode(publicKeyBase64)));
        SecureRandom random = new SecureRandom();
        byte[] aesKey = new byte[32];
        byte[] iv = new byte[12];
        random.nextBytes(aesKey);
        random.nextBytes(iv);

        Cipher aes = Cipher.getInstance("AES/GCM/NoPadding");
        aes.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(aesKey, "AES"), new GCMParameterSpec(128, iv));
        byte[] data = aes.doFinal(json.getBytes(StandardCharsets.UTF_8));

        Cipher rsa = Cipher.getInstance("RSA/ECB/OAEPPadding");
        rsa.init(Cipher.ENCRYPT_MODE, publicKey, CredentialCryptoService.OAEP_SHA256);
        byte[] wrappedKey = rsa.doFinal(aesKey);

        Base64.Encoder b64 = Base64.getEncoder();
        return new SealedRequest(b64.encodeToString(wrappedKey), b64.encodeToString(iv), b64.encodeToString(data));
    }
}
