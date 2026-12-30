using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Utano.API.Filters;

namespace Utano.Integration.Tests;

public class PlatformAdminApiKeyTests
{
    private const string PlatformKey = "test-platform-secret-only-00000000000000000";
    private const string LegacyKey = "legacy-test-key";

    [Theory]
    [InlineData(null, null, 503, false)]
    [InlineData(LegacyKey, LegacyKey, 503, false)]
    [InlineData(PlatformKey, null, 401, false)]
    [InlineData(PlatformKey, LegacyKey, 401, false)]
    [InlineData(PlatformKey, PlatformKey, 200, true)]
    public async Task PlatformRouteRequiresDedicatedCredential(
        string? configured, string? provided, int status, bool forwarded)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ApiKey"] = LegacyKey, ["PlatformAdmin:ApiKey"] = configured
            }).Build();
        var context = new DefaultHttpContext();
        context.Request.Path = "/api/admin/platform/practices";
        context.Request.Headers["Authorization"] = "Bearer tenant-token";
        context.Request.Headers["X-Api-Key"] = LegacyKey;
        if (provided is not null) context.Request.Headers["X-Platform-Api-Key"] = provided;
        context.Response.Body = new MemoryStream();

        var called = false;
        var middleware = new ApiKeyMiddleware(_ => { called = true; return Task.CompletedTask; }, config);
        await middleware.InvokeAsync(context);
        Assert.Equal(status, context.Response.StatusCode);
        Assert.Equal(forwarded, called);
    }

    [Fact]
    public async Task LegacySetupKeyDoesNotAcceptPlatformCredential()
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ApiKey"] = LegacyKey, ["PlatformAdmin:ApiKey"] = PlatformKey
            }).Build();
        var context = new DefaultHttpContext();
        context.Request.Path = "/api/auth/setup";
        context.Request.Headers["X-Platform-Api-Key"] = PlatformKey;
        context.Request.Headers["X-Api-Key"] = PlatformKey;
        context.Response.Body = new MemoryStream();
        var middleware = new ApiKeyMiddleware(_ => throw new InvalidOperationException("Unexpected access"), config);
        await middleware.InvokeAsync(context);
        Assert.Equal(401, context.Response.StatusCode);
    }
}
