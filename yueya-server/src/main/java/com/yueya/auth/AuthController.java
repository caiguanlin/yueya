package com.yueya.auth;

import com.yueya.auth.dto.AuthDtos.Challenge;
import com.yueya.auth.dto.AuthDtos.LoginRequest;
import com.yueya.auth.dto.AuthDtos.LoginResponse;
import com.yueya.auth.dto.AuthDtos.RegisterRequest;
import com.yueya.auth.dto.AuthDtos.SealedRequest;
import com.yueya.auth.dto.AuthDtos.UserInfo;
import com.yueya.common.Result;
import com.yueya.common.UserContext;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import lombok.RequiredArgsConstructor;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

@RestController
@RequestMapping("/api")
@RequiredArgsConstructor
public class AuthController {

    private final AuthService authService;
    private final TokenService tokenService;
    private final CredentialCryptoService credentialCrypto;

    @GetMapping("/health")
    public Result<Map<String, String>> health() {
        return Result.ok(Map.of("status", "up"));
    }

    /** 登录/注册前先取一次性 nonce 和加密公钥；每次提交前都要重新取。 */
    @PostMapping("/auth/challenge")
    public Result<Challenge> challenge() {
        return Result.ok(credentialCrypto.newChallenge());
    }

    /** 请求体是加密信封，见 {@link CredentialCryptoService}；明文结构为 {@link RegisterRequest}。 */
    @PostMapping("/auth/register")
    public Result<LoginResponse> register(@Valid @RequestBody SealedRequest req) {
        return Result.ok(authService.register(credentialCrypto.open(req, RegisterRequest.class)));
    }

    /** 请求体是加密信封，见 {@link CredentialCryptoService}；明文结构为 {@link LoginRequest}。 */
    @PostMapping("/auth/login")
    public Result<LoginResponse> login(@Valid @RequestBody SealedRequest req) {
        return Result.ok(authService.login(credentialCrypto.open(req, LoginRequest.class)));
    }

    @PostMapping("/auth/logout")
    public Result<Void> logout(HttpServletRequest request) {
        String token = AuthInterceptor.extractBearer(request);
        if (token != null) {
            tokenService.revoke(token);
        }
        return Result.ok();
    }

    @GetMapping("/auth/me")
    public Result<UserInfo> me() {
        return Result.ok(authService.me(UserContext.requireUserId()));
    }
}
