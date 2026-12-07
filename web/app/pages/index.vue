<script setup lang="ts">
/**
 * Drivers have nothing to do on the web: everything happens in the iPhone
 * app. Anyone who signs in here who is not an admin lands on this page.
 */
definePageMeta({ layout: 'auth' })
useHead({ title: 'Use the iPhone app' })

const { user, clear } = useUserSession()
const { appName } = useRuntimeConfig().public

async function signOut() {
  await $fetch('/api/auth/logout', { method: 'POST' })
  await clear()
  await navigateTo('/login')
}
</script>

<template>
  <div>
    <div class="auth-logo">
      <BrandLogo />
    </div>
    <AuthHeader
      title="Use the iPhone app"
      :subtitle="user?.firstName ? `Hi, ${user.firstName}` : 'You are signed in'"
    />
    <div class="card p-4">
      <p class="text-[15px] leading-relaxed">
        {{ appName }} runs on your iPhone. Open the app and sign in with the same
        email and password you use here.
      </p>
      <p class="field-hint mt-3">
        This website is only for the people who run the server.
      </p>
      <button
        class="btn-ghost mt-4 w-full"
        type="button"
        @click="signOut"
      >
        Sign out
      </button>
    </div>
  </div>
</template>
