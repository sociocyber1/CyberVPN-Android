package expo.modules.cybervpn

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FirewallPolicyTest {
  private val ownPackage = "space.manus.cybervpn"

  @Test fun disabledFirewallAllowsFlows() {
    assertTrue(shouldAllowFirewallFlow(-1, emptyList(), ownPackage, enabled = false, blockAll = true, blockedPackages = emptySet()))
  }

  @Test fun blockAllAllowsOnlyCyberVpnAndFailsClosedForUnknownUid() {
    assertTrue(shouldAllowFirewallFlow(10001, listOf(ownPackage), ownPackage, enabled = true, blockAll = true, blockedPackages = emptySet()))
    assertFalse(shouldAllowFirewallFlow(10002, listOf("com.example.app"), ownPackage, enabled = true, blockAll = true, blockedPackages = emptySet()))
    assertFalse(shouldAllowFirewallFlow(-1, emptyList(), ownPackage, enabled = true, blockAll = true, blockedPackages = emptySet()))
  }

  @Test fun selectiveFirewallBlocksOnlyResolvedTargetPackages() {
    val blocked = setOf("com.example.blocked")
    assertFalse(shouldAllowFirewallFlow(10002, listOf("com.example.blocked"), ownPackage, enabled = true, blockAll = false, blockedPackages = blocked))
    assertFalse(shouldAllowFirewallFlow(10003, listOf("com.example.shared", "com.example.blocked"), ownPackage, enabled = true, blockAll = false, blockedPackages = blocked))
    assertTrue(shouldAllowFirewallFlow(-1, emptyList(), ownPackage, enabled = true, blockAll = false, blockedPackages = blocked))
    assertTrue(shouldAllowFirewallFlow(10004, listOf("com.example.allowed"), ownPackage, enabled = true, blockAll = false, blockedPackages = blocked))
  }
}
