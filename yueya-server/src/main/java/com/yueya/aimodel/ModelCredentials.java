package com.yueya.aimodel;

import com.yueya.common.BizException;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Base64;

@Component
public class ModelCredentials {
    private final String encodedKey;
    private final SecureRandom random = new SecureRandom();

    public ModelCredentials(@Value("${yueya.ai.encryption-key:}") String encodedKey) {
        this.encodedKey = encodedKey;
    }

    private Cipher cipher(int mode, byte[] iv) throws GeneralSecurityException {
        byte[] key = Base64.getDecoder().decode(encodedKey);
        if (key.length != 32) throw new BizException(503, "请配置有效的 AI_ENCRYPTION_KEY");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(mode, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
        return cipher;
    }

    public String encrypt(String plain) {
        byte[] iv = new byte[12];
        random.nextBytes(iv);
        try {
            byte[] bytes = cipher(Cipher.ENCRYPT_MODE, iv).doFinal(plain.getBytes(StandardCharsets.UTF_8));
            return Base64.getEncoder().encodeToString(ByteBuffer.allocate(iv.length + bytes.length).put(iv).put(bytes).array());
        } catch (GeneralSecurityException | IllegalArgumentException ex) {
            throw new BizException(503, "保存凭据失败，请检查 AI_ENCRYPTION_KEY");
        }
    }

    public String decrypt(String encoded) {
        try {
            ByteBuffer data = ByteBuffer.wrap(Base64.getDecoder().decode(encoded));
            byte[] iv = new byte[12];
            data.get(iv);
            return new String(cipher(Cipher.DECRYPT_MODE, iv).doFinal(data.array(), iv.length, data.remaining()),
                    StandardCharsets.UTF_8);
        } catch (GeneralSecurityException | IllegalArgumentException | java.nio.BufferUnderflowException ex) {
            throw new BizException(503, "无法读取供应商凭据，请管理员检查部署密钥");
        }
    }
}
