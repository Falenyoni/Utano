using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Npgsql;
using Utano.Module.Core.Modules;
using Utano.Module.Identity.DatabaseMappings;
using Utano.Module.Identity.Domain.Entities;
using Utano.Module.Identity.Features.Admin;

namespace Utano.Integration.Tests;

// Requires a disposable local Postgres database. Never accept a remote connection.
// CI provisions the database explicitly; normal developer unit tests can skip it.
public sealed class PlatformDatabaseFactAttribute : FactAttribute
{
    public PlatformDatabaseFactAttribute()
    {
        if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("UTANO_PLATFORM_TEST_DB")))
            Skip = "Requires disposable localhost Postgres database utano_platform_test.";
    }
}

public class PlatformSubscriptionDatabaseTests
{
    private sealed record Descriptor(string FeatureKey, string Plan) : IModuleDescriptor
    {
        public IReadOnlyList<string> AllPermissions => [];
        public IReadOnlyList<string> GetPermissionsForRole(string roleName) => [];
    }

    [PlatformDatabaseFact]
    public async Task RestartRestoresFeaturesAndWritesAudit_WithoutChangingOtherPractice()
    {
        var connection = new NpgsqlConnectionStringBuilder(
            Environment.GetEnvironmentVariable("UTANO_PLATFORM_TEST_DB"));
        Assert.Contains(connection.Host, new[] { "localhost", "127.0.0.1" });
        Assert.Equal("utano_platform_test", connection.Database);
        var options = new DbContextOptionsBuilder<IdentityDbContext>().UseNpgsql(connection.ConnectionString).Options;
        await using var db = new IdentityDbContext(options);
        await db.Database.MigrateAsync();

        var suffix = Guid.NewGuid().ToString("N")[..10];
        var practice = Practice.Create("Demo clinic " + suffix, suffix + "@example.test", "000", "Test");
        practice.StartTrial(-1);
        practice.SetSubscription(SubscriptionTier.Starter, SubscriptionStatus.Active, null);
        var pending = Practice.Create("Pending clinic " + suffix, "pending-" + suffix + "@example.test", "000", "Test");
        db.Practices.AddRange(practice, pending);
        db.Users.Add(User.Create(practice.Id, "Test", "Admin", suffix + "@example.test", "not-a-real-hash", "Admin"));
        db.Users.Add(User.Create(pending.Id, "Pending", "Admin", "pending-" + suffix + "@example.test", "not-a-real-hash", "Admin", false));
        var oldFeature = PracticeFeature.Create(practice.Id, "clinical_notes");
        oldFeature.Disable();
        db.PracticeFeatures.Add(oldFeature);
        await db.SaveChangesAsync();
        db.ChangeTracker.Clear();

        var current = await db.Practices.AsNoTracking().SingleAsync(p => p.Id == practice.Id);
        var other = await db.Practices.AsNoTracking().SingleAsync(p => p.Id == pending.Id);
        var endpoint = new PlatformPracticesEndpoint(db,
            [new Descriptor("core", "free"), new Descriptor("clinical_notes", "professional"), new Descriptor("enterprise", "enterprise")])
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };
        endpoint.Request.Headers["X-Platform-Actor"] = "operator@example.test";

        var result = await endpoint.Change(current.Id, new PlatformSubscriptionRequest(
            "restart-trial", 30, null, null, "Pilot trial restart", current.UpdatedAt), default);
        Assert.IsType<NoContentResult>(result);
        db.ChangeTracker.Clear();
        var updated = await db.Practices.AsNoTracking().SingleAsync(p => p.Id == current.Id);
        Assert.Equal(SubscriptionTier.Professional, updated.SubscriptionTier);
        Assert.Equal(SubscriptionStatus.Trial, updated.SubscriptionStatus);
        Assert.True(updated.TrialEndsAt > DateTimeOffset.UtcNow.AddDays(29));
        var features = await db.PracticeFeatures.AsNoTracking().Where(f => f.PracticeId == current.Id).ToListAsync();
        Assert.True(features.Single(f => f.FeatureKey == "core").IsEnabled);
        Assert.True(features.Single(f => f.FeatureKey == "clinical_notes").IsEnabled);
        Assert.False(features.Single(f => f.FeatureKey == "enterprise").IsEnabled);
        var audit = await db.PlatformSubscriptionAudits.AsNoTracking().SingleAsync(a => a.PracticeId == current.Id);
        Assert.Equal("operator@example.test", audit.Actor);
        Assert.Contains("Starter", audit.Before);
        Assert.Contains("Professional", audit.After);

        // A stale version cannot apply a second change.
        var stale = await endpoint.Change(current.Id, new PlatformSubscriptionRequest(
            "extend-trial", 30, null, null, "Duplicate old request", current.UpdatedAt), default);
        Assert.IsType<ConflictObjectResult>(stale);
        var unverified = await endpoint.Change(other.Id, new PlatformSubscriptionRequest(
            "set-plan", null, "Professional", DateTimeOffset.UtcNow.AddDays(30), "Unverified account", other.UpdatedAt), default);
        Assert.IsType<BadRequestObjectResult>(unverified);
        Assert.Equal(0, await db.PlatformSubscriptionAudits.CountAsync(a => a.PracticeId == other.Id));
        var untouched = await db.Practices.AsNoTracking().SingleAsync(p => p.Id == other.Id);
        Assert.Equal(SubscriptionTier.Starter, untouched.SubscriptionTier);

        // Public directory projection should not include patient/account details.
        var listed = Assert.IsType<OkObjectResult>(await endpoint.List(suffix, 1, 25, default));
        var json = JsonSerializer.Serialize(listed.Value);
        Assert.Contains(practice.Name, json);
        Assert.DoesNotContain("ContactEmail", json);
        Assert.DoesNotContain("PasswordHash", json);
    }
}
