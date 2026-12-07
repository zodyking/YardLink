<script setup lang="ts">
/**
 * Server admin shell: users, server settings and the admin's own account.
 * Day-to-day work happens in the iPhone app; this is only for running the server.
 */
import { roleLabel } from '#shared/utils/domain'
import type { AppIconName } from '~/components/AppIcon.vue'

const route = useRoute()
const { user, clear } = useUserSession()
const { appName } = useRuntimeConfig().public
const drawerOpen = ref(false)

const nav: Array<{
  section: string
  items: Array<{ to: string, label: string, icon: AppIconName, exact?: boolean }>
}> = [
  {
    section: 'Server',
    items: [
      { to: '/admin', label: 'Users', icon: 'drivers', exact: true },
      { to: '/admin/settings', label: 'Settings', icon: 'company' },
      { to: '/admin/account', label: 'Account', icon: 'account' },
    ],
  },
]

function navActive(to: string, exact?: boolean) {
  return exact ? route.path === to : route.path.startsWith(to)
}

const heading = computed(() => {
  for (const group of nav) {
    const hit = group.items.find(item => navActive(item.to, item.exact))
    if (hit) return hit.label
  }
  return 'Admin'
})

watch(() => route.fullPath, () => {
  drawerOpen.value = false
})

async function signOut() {
  await $fetch('/api/auth/logout', { method: 'POST' })
  await clear()
  await navigateTo('/login')
}
</script>

<template>
  <div class="a-shell">
    <nav
      class="a-nav a-nav-fixed"
      aria-label="Admin navigation"
    >
      <div class="brand !items-start px-3 pb-4">
        <b>{{ appName }}</b>
        <i
          class="brand-rule"
          aria-hidden="true"
        />
      </div>
      <template
        v-for="group in nav"
        :key="group.section"
      >
        <div class="a-nav-section">
          {{ group.section }}
        </div>
        <NuxtLink
          v-for="item in group.items"
          :key="item.to"
          :to="item.to"
          :class="{ on: navActive(item.to, item.exact) }"
          :aria-current="navActive(item.to, item.exact) ? 'page' : undefined"
        >
          <AppIcon
            class="n-ico"
            :name="item.icon"
          />
          {{ item.label }}
        </NuxtLink>
      </template>
    </nav>

    <div class="a-body">
      <header class="a-topbar">
        <button
          class="a-menu-btn min-h-11 px-2 text-lg"
          aria-label="Open navigation"
          @click="drawerOpen = true"
        >
          <AppIcon
            name="menu"
            :size="22"
          />
        </button>
        <strong class="font-[family-name:var(--font-display)] text-sm tracking-wide">{{ heading }}</strong>
        <div class="ml-auto flex items-center gap-3">
          <span class="hidden text-xs text-white/70 sm:inline">{{ user?.fullName }} · {{ roleLabel(user?.role) }}</span>
          <button
            class="inline-flex min-h-11 items-center gap-2 rounded-[var(--radius-sm)] bg-white/10 px-3 text-xs font-semibold"
            @click="signOut"
          >
            <AppIcon
              name="signout"
              :size="16"
            />
            Sign out
          </button>
        </div>
      </header>

      <main
        class="a-main"
      >
        <slot />
      </main>
    </div>

    <div
      v-if="drawerOpen"
      class="a-drawer"
      @click.self="drawerOpen = false"
    >
      <nav
        class="a-nav"
        aria-label="Admin navigation"
      >
        <div class="brand !items-start px-3 pb-4">
          <b>{{ appName }}</b>
          <i
            class="brand-rule"
            aria-hidden="true"
          />
        </div>
        <template
          v-for="group in nav"
          :key="group.section"
        >
          <div class="a-nav-section">
            {{ group.section }}
          </div>
          <NuxtLink
            v-for="item in group.items"
            :key="item.to"
            :to="item.to"
            :class="{ on: navActive(item.to, item.exact) }"
          >
            <AppIcon
              class="n-ico"
              :name="item.icon"
            />
            {{ item.label }}
          </NuxtLink>
        </template>
      </nav>
    </div>
  </div>
</template>
